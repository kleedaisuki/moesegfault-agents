import { parseJson, stringifyJson, canonicalJson, cloneJson } from './json.js';
import type { Env, Principal } from './types.js';
import { HttpError, json, readJson, encoder, seconds, id as newId } from './util.js';
import { ensureSession, forwardSession, forwardChat, type SessionRecord } from './responses.js';
import { ensureAllowance, readUsageSummary } from './billing.js';
import { modelRegistry, platformModels, normalizeModel, accountLimits, resolveTools, type JsonRecord } from './management/registry.js';
import { skills, resolveSkills } from './management/skills.js';
import { notModified } from './session-views.js';
import { apiKeys, providerKeys, normalizeBaseUrl } from './management/credentials.js';
import { invalidMessageBody, invalidRequest as bad, isObject, messageFields, readManagementBody, userMessages } from './user-messages.js';
export { accountLimits, resolveTools, resolveSkills };
export { providerCredential, normalizeBaseUrl } from './management/credentials.js';
export const syncAllowance = ensureAllowance;
async function agent(env: Env, owner: string, id: string): Promise<JsonRecord | null> {
  const row = await env.DB.prepare('SELECT config_json FROM agents WHERE account_id=? AND id=? AND deleted_at IS NULL').bind(owner, id).first<{ config_json: string }>();
  return row ? parseJson<any>(row.config_json) : null;
}
async function unblocked(env: Env, owner: string): Promise<void> {
  if (await env.DB.prepare('SELECT account_id FROM resource_account_blocks WHERE account_id=?').bind(owner).first()) throw new HttpError(402, 'resource_account_blocked', 'Storage accounting requires reconciliation before creating resources');
}
async function agents(req: Request, env: Env, owner: string, id?: string): Promise<Response> {
  if (req.method === 'GET' && !id) {
    const rows = await env.DB.prepare('SELECT config_json FROM agents WHERE account_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT 1000').bind(owner).all<{ config_json: string }>();
    return json({ object: 'list', data: rows.results.map(row => parseJson<any>(row.config_json)) });
  }
  if (req.method === 'GET' && id) {
    const previous = await agent(env, owner, id);
    if (!previous) throw new HttpError(404, 'not_found', 'Agent not found');
    return json(previous);
  }
  if (req.method === 'DELETE' && id) {
    const deleted = await env.DB.prepare('UPDATE agents SET deleted_at=?,updated_at=? WHERE account_id=? AND id=? AND deleted_at IS NULL RETURNING id').bind(Date.now(), Date.now(), owner, id).first();
    if (!deleted) throw new HttpError(409, 'agent_not_deletable', 'Agent does not exist or still has active sessions');
    return json({ id, object: 'agent.deleted', deleted: true });
  }
  const create = req.method === 'POST' && !id;
  if (!create && !(id && ['PUT', 'PATCH'].includes(req.method))) throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  const input = await readManagementBody(req);
  const allowed = ['name', 'model', 'instructions', 'tools', 'skills', 'compaction_percent', 'workspace', 'tool_services'];
  if (!isObject(input)) return bad('Agent configuration must be an object');
  if (Object.keys(input).some(key => !allowed.includes(key))) bad('Unknown agent configuration field');
  const previous = id ? await agent(env, owner, id) : null;
  if (id && !previous) throw new HttpError(404, 'not_found', 'Agent not found');
  const merged = req.method === 'PATCH' ? { ...previous, ...input } : input;
  const value: JsonRecord = { instructions: '', tools: ['time'], skills: [], compaction_percent: 80, workspace: false, ...merged };
  if (typeof value.name !== 'string' || !value.name.trim() || encoder.encode(value.name).length > 100) bad('name must contain 1 to 100 bytes');
  if (typeof value.instructions !== 'string' || encoder.encode(value.instructions).length > 65536) bad('instructions exceed 64 KiB');
  if (!Array.isArray(value.tools) || value.tools.some((s: unknown) => typeof s !== 'string') || !Array.isArray(value.skills) || value.skills.some((s: unknown) => typeof s !== 'string') || typeof value.workspace !== 'boolean' || !Number.isInteger(value.compaction_percent) || value.compaction_percent < 1 || value.compaction_percent > 99) bad('Invalid agent configuration');
  let tools: JsonRecord[];
  try { value.model = await normalizeModel(env, owner, value.model); tools = resolveTools(value.tools, value.workspace); } catch (error) { return bad(error instanceof Error ? error.message : 'Invalid agent configuration'); }
  await resolveSkills(env, owner, value.skills);
  await validateToolServices(env, owner, value.tool_services);
  await unblocked(env, owner);
  const time = Date.now();
  const result: JsonRecord = { id: id ?? crypto.randomUUID(), owner_id: owner, name: value.name, revision: previous ? previous.revision + 1 : 1, model: value.model, instructions: value.instructions, tools: value.tools, skills: value.skills, compaction_percent: value.compaction_percent, workspace: value.workspace, ...(value.tool_services && Object.keys(value.tool_services).length ? { tool_services: value.tool_services } : {}), created_at_ms: previous?.created_at_ms ?? time, updated_at_ms: time };
  if (previous) {
    const statement = env.DB.prepare("UPDATE agents SET name=?,config_json=?,updated_at=? WHERE account_id=? AND id=? AND deleted_at IS NULL AND CAST(json_extract(config_json,'$.revision') AS INTEGER)=? RETURNING id").bind(result.name, stringifyJson(result), time, owner, id!, previous.revision);
    const changed = result.instructions !== previous.instructions || stringifyJson([...new Set(result.tools)].sort()) !== stringifyJson([...new Set(previous.tools)].sort());
    const configuration = { agent_revision: result.revision, instructions: result.instructions, tools };
    const statements = [statement];
    if (changed) statements.push(env.DB.prepare('INSERT INTO agent_configuration_revisions(account_id,agent_id,revision,payload,created_at) SELECT account_id,id,?,?,? FROM agents WHERE account_id=? AND id=? AND config_json=? ON CONFLICT(account_id,agent_id,revision) DO NOTHING').bind(result.revision, stringifyJson(configuration), time, owner, id!, stringifyJson(result)));
    const writes = await env.DB.batch(statements);
    if (!writes[0].results.length) throw new HttpError(409, 'conflict', 'Agent changed concurrently');
  } else {
    const limits = await accountLimits(env, owner);
    const inserted = await env.DB.prepare('INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agents WHERE account_id=? AND deleted_at IS NULL)<? RETURNING id').bind(result.id, owner, result.name, stringifyJson(result), time, time, owner, limits.max_agents).first();
    if (!inserted) throw new HttpError(429, 'agent_limit', "Your plan's agent limit has been reached");
  }
  return json(result, create ? 201 : 200);
}
async function validateToolServices(env: Env, owner: string, services: JsonRecord | undefined): Promise<void> {
  if (!services) return;
  const invalid = (): never => bad('Tool service route or owned credential is invalid');
  const array = (value: unknown): boolean => Array.isArray(value);
  const identifier = (v: unknown): boolean => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(v);
  const model = (v: unknown): boolean => typeof v === 'string' && !!v && encoder.encode(v).length <= 256 && v.trim() === v && !/\p{Cc}/u.test(v);
  if (typeof services !== 'object' || array(services) || Object.keys(services).some(k => !['code_interpreter', 'image_generation', 'web_search'].includes(k))) invalid();
  for (const [kind, service] of Object.entries(services) as [string, JsonRecord][]) {
    if (service == null) continue;
    if (typeof service !== 'object' || array(service)) invalid();
    if (kind === 'code_interpreter') {
      service.provider ??= 'platform';
      if (Object.keys(service).some(k => !['provider', 'credential_id'].includes(k)) || !(service.provider === 'platform' ? !service.credential_id : service.provider === 'workspace_daemon' && identifier(service.credential_id))) invalid();
    }
    if (kind === 'web_search') {
      service.provider ??= 'openai_responses'; service.max_output_tokens ??= 1024; service.max_tool_calls ??= 4;
      if (Object.keys(service).some(k => !['provider', 'credential_id', 'model', 'max_output_tokens', 'max_tool_calls'].includes(k))) invalid();
      const route = service.provider === 'platform_deepseek' ? !service.credential_id && !service.model : service.provider === 'deepseek_search' ? identifier(service.credential_id) && !service.model : service.provider === 'openai_responses' && identifier(service.credential_id) && model(service.model);
      if (!route || !Number.isInteger(service.max_output_tokens) || service.max_output_tokens < 64 || service.max_output_tokens > 8192 || !Number.isInteger(service.max_tool_calls) || service.max_tool_calls < 1 || service.max_tool_calls > 8) invalid();
    }
    if (kind === 'image_generation') {
      service.provider ??= 'platform';
      if (Object.keys(service).some(k => !['provider', 'credential_id', 'model', 'asset_hosts', 'capabilities'].includes(k)) || !['platform', 'openai_images', 'openrouter_images'].includes(service.provider) || (service.provider === 'platform' ? !!service.credential_id : !identifier(service.credential_id)) || (service.model != null && !model(service.model))) invalid();
      if (service.asset_hosts != null) {
        if (!Array.isArray(service.asset_hosts) || service.asset_hosts.length > 16) invalid();
        for (const host of service.asset_hosts) {
          if (typeof host !== 'string' || host.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(host)) invalid();
          try { normalizeBaseUrl('openai', `https://${host}`); } catch { invalid(); }
        }
        service.asset_hosts = [...new Set(service.asset_hosts)].sort();
        if (!service.asset_hosts.length) delete service.asset_hosts;
      }
      if (service.capabilities != null) {
        const c = { edit: false, max_references: 0, mask: false, partial_images: 0, output_formats: ['png'], transparent: false, sizes: [], qualities: [], input_fidelity: [], moderation: [], output_compression: false, ...service.capabilities };
        if (service.provider === 'platform' || c.version !== 1 || Object.keys(c).some(k => !['version', 'edit', 'max_references', 'mask', 'partial_images', 'output_formats', 'transparent', 'sizes', 'qualities', 'input_fidelity', 'moderation', 'output_compression'].includes(k)) || ['edit', 'mask', 'transparent', 'output_compression'].some(k => typeof c[k] !== 'boolean') || !Number.isInteger(c.max_references) || c.max_references < 0 || c.max_references > 16 || !Number.isInteger(c.partial_images) || c.partial_images < 0 || c.partial_images > 3 || (c.edit ? c.max_references === 0 : c.max_references > 0 || c.mask)) invalid();
        for (const [field, allowed, max] of [['output_formats', ['png', 'jpeg', 'webp'], 3], ['qualities', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 6], ['input_fidelity', ['low', 'high'], 2], ['moderation', ['auto', 'low'], 2]] as [string, string[], number][]) {
          if (!Array.isArray(c[field]) || c[field].some((v: unknown) => typeof v !== 'string' || !allowed.includes(v)) || new Set(c[field]).size > max) invalid();
          c[field] = [...new Set(c[field])].sort();
        }
        if (!c.output_formats.length || (c.transparent && c.output_formats.every((f: string) => f === 'jpeg')) || !Array.isArray(c.sizes) || new Set(c.sizes).size > 32 || c.sizes.some((size: unknown) => { if (typeof size !== 'string' || size.length > 16 || !/^\d+x\d+$/.test(size)) return true; const [w, h] = size.split('x').map(Number); return w < 1 || h < 1 || w > 16384 || h > 16384 || w * h > 64 * 1024 * 1024; })) invalid();
        c.sizes = [...new Set(c.sizes)].sort(); service.capabilities = c;
      }
    }
    if (service.credential_id) {
      const credential = await env.DB.prepare('SELECT id,protocol FROM provider_keys WHERE account_id=? AND id=?').bind(owner, service.credential_id).first<JsonRecord>();
      if (!credential || credential.protocol !== 'openai') invalid();
    }
  }
  for (const key of Object.keys(services)) if (services[key] == null) delete services[key];
}
async function sessionRecord(env: Env, owner: string, id: string): Promise<SessionRecord> {
  const row = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, id).first<{ config_snapshot_json: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'Session not found');
  return parseJson<any>(row.config_snapshot_json);
}
async function sessions(req: Request, env: Env, owner: string, parts: string[], url: URL): Promise<Response> {
  const [id, route, subaction] = parts;
  const action = route === 'workspace' && subaction ? `workspace-${subaction}` : route;
  if (!id && req.method === 'GET') {
    const rows = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? ORDER BY created_at DESC,id LIMIT 1000').bind(owner).all<{ config_snapshot_json: string }>();
    return json({ object: 'list', data: rows.results.map(row => parseJson<any>(row.config_snapshot_json)) });
  }
  const session = await sessionRecord(env, owner, id);
  if (req.method === 'GET' && !action) return forwardSession(env, session, '/status', undefined, 'GET');
  if (req.method === 'DELETE' && !action) return forwardSession(env, session, '/close', undefined, 'DELETE');
  if (req.method === 'GET' && ['view', 'messages', 'export'].includes(action)) {
    if (action === 'view' && url.search) bad('Session views do not accept query parameters');
    const response = await forwardSession(env, session, `/${action}${url.search}`, undefined, 'GET');
    const etag = response.headers.get('ETag');
    if (etag && notModified(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers: response.headers });
    return response;
  }
  if (action === 'workspace-archive' && req.method === 'GET') {
    if (url.search) bad('Workspace downloads do not accept query fields');
    return forwardSession(env, session, '/workspace/archive', undefined, 'GET');
  }
  if ((action === 'workspace-commit' || action === 'workspace-restore') && req.method === 'POST') {
    if (url.search) bad('Workspace actions do not accept query parameters');
    return forwardSession(env, session, `/workspace/${action.slice('workspace-'.length)}`, await readManagementBody(req));
  }
  if (action === 'resume' && req.method === 'POST') {
    const limits = await accountLimits(env, owner);
    if (session.status === 'closed') {
      const current = { ...session, status: 'idle' };
      const admitted = await env.DB.prepare("UPDATE sessions SET status='idle',closed_at=NULL,config_snapshot_json=? WHERE account_id=? AND id=? AND status='closed' AND (SELECT count(*) FROM sessions WHERE account_id=? AND status!='closed')<? RETURNING id").bind(stringifyJson(current), owner, id, owner, limits.max_concurrent_sessions).first();
      if (!admitted) throw new HttpError(409, 'session_not_resumable', "Session is busy or your plan's session limit has been reached");
      Object.assign(session, current);
    }
    if (session.status !== 'idle') throw new HttpError(409, 'session_busy', 'Session is busy');
    return forwardSession(env, session, '/resume', session);
  }
  if (req.method === 'POST' && action === 'steer') {
    const input = await readManagementBody(req);
    if (!isObject(input) || typeof input.content !== 'string' || Object.keys(input).some(key => key !== 'content')) return invalidMessageBody();
    if (!input.content.trim() || encoder.encode(input.content).length > 65536) bad('Steering content must contain 1 to 65536 bytes');
    return forwardSession(env, session, '/steer', { content: input.content });
  }
  if (req.method === 'POST' && action === 'messages') {
    const input = await readManagementBody(req);
    if (!isObject(input) || Object.keys(input).some(key => !['messages', 'content', 'stream'].includes(key))
      || (input.content != null && typeof input.content !== 'string')
      || (Object.hasOwn(input, 'stream') && typeof input.stream !== 'boolean')) return invalidMessageBody();
    const messages = messageFields(Object.hasOwn(input, 'messages') ? input.messages : []);
    if (typeof input.content === 'string') {
      if (messages.length || input.stream || !input.content.trim() || encoder.encode(input.content).length > 65536) bad('Supply content text or messages, not both; content accepts 1 to 65536 bytes');
      return forwardSession(env, session, '/steer', { content: input.content });
    }
    return forwardChat(req, env, session, { messages: userMessages(messages), stream: input.stream ?? false });
  }
  throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
}
async function account(env: Env, principal: Principal): Promise<Response> {
  await ensureAllowance(env, principal.account_id);
  const limits = await accountLimits(env, principal.account_id);
  const usage = await readUsageSummary(env, principal.account_id) as JsonRecord;
  const subscription = new URL(env.IDENTITY_ISSUER === 'https://identity-staging.moesegfault.dev' ? 'https://subscribe-staging.moesegfault.dev/' : 'https://subscribe.moesegfault.dev/');
  subscription.searchParams.set('app', 'agents');
  subscription.searchParams.set('return_to', `${env.IDENTITY_ISSUER === 'https://identity-staging.moesegfault.dev' ? 'https://adash-staging.moesegfault.dev' : 'https://adash.moesegfault.dev'}/billing/return`);
  const body = { account_id: principal.account_id, plan: limits.plan, limits: { agents: limits.max_agents, agent_configs: limits.max_agents, concurrent_sessions: limits.max_concurrent_sessions, concurrent_runs: limits.max_concurrent_runs }, credit_microusd: '__exact_wallet_credit__', csrf_token: principal.csrf_token ?? null, subscription_url: subscription.href, billing_mode: ['test', 'live'].includes(env.BILLING_MODE ?? '') ? env.BILLING_MODE : null };
  return new Response(stringifyJson(body).replace('\"__exact_wallet_credit__\"', String(BigInt(usage.wallet.available_microusd))), { headers: { 'Content-Type': 'application/json' } });
}
async function diagnostics(req: Request, env: Env, owner: string): Promise<Response> {
  if (!env.DIAGNOSTICS) throw new HttpError(503, 'diagnostics_unavailable', 'Diagnostics storage is unavailable');
  const input = await readJson<JsonRecord>(req, 16384);
  const token = (value: unknown, max: number): boolean => typeof value === 'string' && value.length >= 1 && value.length <= max && /^[a-zA-Z0-9_.:/-]+$/.test(value);
  if (!input || input.consent !== true || !['magents', 'adash'].includes(input.client) || !token(input.version, 64) || !token(input.platform, 64) || (input.error_code != null && !token(input.error_code, 64)) || (input.request_id != null && !token(input.request_id, 128)) || Object.keys(input).some(k => !['consent', 'client', 'version', 'platform', 'error_code', 'request_id'].includes(k))) throw new HttpError(400, 'invalid_diagnostic', 'Diagnostics require consent and bounded client metadata');
  const id = newId('diag'), time = seconds();
  const result = await env.DB.prepare("INSERT INTO diagnostic_reports(id,account_id,payload_json,created_at,expires_at) SELECT ?1,?2,'{}',?3,?4 WHERE (SELECT count(*) FROM diagnostic_reports WHERE account_id=?2 AND created_at>?5)<5").bind(id, owner, time, time + 7 * 86400, time - 3600).run();
  if (result.meta.changes !== 1) throw new HttpError(429, 'diagnostics_rate_limited', 'Diagnostics are limited to five submissions per hour');
  await env.DIAGNOSTICS.put(`diagnostics/${id}.json`, stringifyJson({ id, owner_id: owner, received_at_ms: time * 1000, expires_at_ms: (time + 7 * 86400) * 1000, schema_version: 1, submission: input }));
  return json({ id, accepted: true, retention_days: 7 }, 202);
}
export async function management(req: Request, env: Env, principal: Principal, _ctx: ExecutionContext): Promise<Response | undefined> {
  const url = new URL(req.url), parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts[0] !== 'v1') return undefined;
  const [_, route, id, action] = parts, owner = principal.account_id;
  if (route === 'account' && parts.length === 2 && req.method === 'GET') return account(env, principal);
  if (['account', 'api-keys', 'provider-keys', 'diagnostics'].includes(route) && principal.via_api_key) throw new HttpError(403, 'human_authentication_required', 'human_authentication_required', { type: 'authentication_error' });
  if (route === 'api-keys' && parts.length <= 3) return apiKeys(req, env, owner, id);
  if (route === 'provider-keys' && parts.length <= 3) return providerKeys(req, env, owner, id);
  if (route === 'diagnostics' && parts.length === 2 && req.method === 'POST') return diagnostics(req, env, owner);
  if (route === 'usage' && parts.length === 2 && req.method === 'GET') return json(await readUsageSummary(env, owner));
  if (route === 'agents' && parts.length <= 3) return agents(req, env, owner, id);
  if (route === 'agents' && id && action === 'sessions' && parts.length === 4) {
    if (req.method === 'POST') return json(await ensureSession(env, owner, id), 201);
    if (req.method === 'GET') {
      if (!await agent(env, owner, id)) throw new HttpError(404, 'not_found', 'Agent not found');
      const rows = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND agent_id=? ORDER BY created_at DESC,id LIMIT 1000').bind(owner, id).all<{ config_snapshot_json: string }>();
      return json({ object: 'list', data: rows.results.map(row => parseJson<any>(row.config_snapshot_json)) });
    }
    throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  }
  if (route === 'sessions' && (parts.length === 2 && req.method === 'GET' || parts.length === 3 || parts.length === 4
    || parts.length === 5 && parts[3] === 'workspace' && ['archive', 'commit', 'restore'].includes(parts[4]))) return sessions(req, env, owner, parts.slice(2), url);
  if (route === 'skills' && parts.length <= 3) return skills(req, env, principal, id);
  if (route === 'models' && parts.length === 2 && req.method === 'GET') {
    const rows = await env.DB.prepare('SELECT config_json FROM agents WHERE account_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT 1000').bind(owner).all<{ config_json: string }>();
    const available = modelRegistry(env);
    return json({ object: 'list', data: rows.results.map(row => { const value = parseJson<any>(row.config_json); return { id: value.id, object: 'model', created: Math.floor(value.created_at_ms / 1000), owned_by: owner }; }), available_models: available, available_platform_models: platformModels(env, available) });
  }
  return undefined;
}
