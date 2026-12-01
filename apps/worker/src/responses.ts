import { parseJson, stringifyJson, canonicalJson, cloneJson, copyNumberSources } from './json.js';
import type { Env, Principal } from './types.js';
import { HttpError, json, id, now, readJson, sha256hex } from './util.js';
import { resolveSkills, resolveTools, accountLimits } from './management.js';
import { validateClientRequest, validateClientProvider } from './client-tools.js';
import { providerConfig } from './provider.js';
import { prepareCodeTool } from './tools/code.js';
import { TraceContext } from './telemetry.js';
import { prepareImageTool } from './tools/image.js';
import { programmaticDefinitions } from './tools/programmatic.js';
import { normalizeResponseControls, validateResponseControls } from './controls.js';
import { validateAttachments } from './attachments.js';
import { createNativeItemContext, resolveNativeInput, invalidNativeItemLookup } from './native-item-handles.js';
import { expandCompactionContext, pinnedHash } from './auxiliary.js';
import { prepareFileSearchTool } from './tools/file-search.js';
import { ensureAllowance } from './billing.js';
import { relayChat } from './chat-relay.js';
import type { Value } from './provider.js';
import { hasResponseQuery, responseInputPage, responseRetrieval } from './response-queries.js';
import { invalidMessageBody, invalidRequest, isObject, messageFields, readManagementBody, userMessages } from './user-messages.js';

export interface SessionRecord { id: string; owner_id: string; agent_id: string; status: string; pinned: Value; runtime_profile: string; created_at_ms: number; last_input_at_ms: number; input_revision: number; [key: string]: Value }
export interface ExecutionContextOptions { connectionId?: string; connectionExpiresAt?: number; warmup?: boolean; acceptedInputAlreadyRecorded?: boolean; parentResponseId?: string }
interface SessionSeed { pinned?: Value; configuration?: Value; runtime_profile?: string; workspace_snapshot?: Value; workspace_branch?: Value; response?: Value; messages?: Value[]; journal?: Value[] }
interface Route { id: string; session_id: string; agent_id: string; request_hash: string }
export function canonical(value: Value): string { return canonicalJson(value); }

export async function getSession(env: Env, owner: string, sessionId: string): Promise<SessionRecord> {
  const row = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, sessionId).first<{ config_snapshot_json: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'Session not found');
  return parseJson<Value>(row.config_snapshot_json);
}
export async function forwardSession(env: Env, session: SessionRecord, path: string, body?: Value, method = 'POST', traceparent?: string, signal?: AbortSignal): Promise<Response> {
  const namespace = session.runtime_profile === 'standard4g' ? env.SESSION_4G : env.SESSIONS;
  return namespace.get(namespace.idFromName(`${session.owner_id}:${session.id}`)).fetch(new Request(`https://session${path}`, { method, headers: { 'Content-Type': 'application/json', ...(traceparent ? { traceparent: TraceContext.fromTraceparent(traceparent).traceparent() } : {}) }, body: body === undefined ? undefined : stringifyJson(body), signal }));
}
export async function forwardChat(req: Request, env: Env, session: SessionRecord, body: Value): Promise<Response> {
  const traceparent = req.headers.get('traceparent') ?? undefined;
  const source = await forwardSession(env, session, '/run', body, 'POST', traceparent);
  const response = relayChat(source, {model:session.agent_id,signal:req.signal,sessionId:session.id,traceparent,read:(run,signal)=>forwardSession(env,session,`/chat-runs/${run}?stream=true`,undefined,'GET',traceparent,signal)});
  const headers = new Headers(response.headers); headers.set('X-Agents-Session', session.id);
  return new Response(response.body, {status:response.status,headers});
}
export async function ensureSession(env: Env, owner: string, agentId: string, sessionId = crypto.randomUUID(), seed?: SessionSeed): Promise<SessionRecord> {
  const existing = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, sessionId).first<{ config_snapshot_json: string }>();
  if (existing) {
    const session: SessionRecord = parseJson<Value>(existing.config_snapshot_json);
    if (session.agent_id !== agentId) throw new HttpError(400, 'invalid_request_error', 'The session belongs to a different agent');
    const initialized = await forwardSession(env, session, '/init', seed ? { record: session, inherited: seed } : session);
    if (!initialized.ok) throw new HttpError(initialized.status, 'session_initialization_failed', await initialized.text());
    return session;
  }
  const row = await env.DB.prepare('SELECT config_json FROM agents WHERE account_id=? AND id=? AND deleted_at IS NULL').bind(owner, agentId).first<{ config_json: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'Agent not found');
  const agent = row ? parseJson<Value>(row.config_json) : { model: seed!.pinned.model };
  const pinned = seed?.pinned ?? await pinAgent(env, owner, agent);
  const at = now();
  const session: SessionRecord = { id: sessionId, owner_id: owner, agent_id: agentId, status: 'idle', created_at_ms: at, last_input_at_ms: at, input_revision: 0, pinned, workspace_snapshot: seed?.workspace_snapshot ?? null, runtime_profile: seed?.runtime_profile ?? 'basic1g', ...(seed && Object.hasOwn(seed, 'configuration') ? { configuration: seed.configuration } : {}) };
  await ensureAllowance(env, owner);
  const limits = await accountLimits(env, owner);
  const result = await env.DB.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) SELECT ?,?,?,?,'active',?,?,?,?,? WHERE (SELECT COUNT(*) FROM sessions WHERE account_id=? AND status!='closed') < ? ON CONFLICT(id) DO NOTHING RETURNING id").bind(sessionId, owner, agentId, (session.runtime_profile === 'standard4g' ? env.SESSION_4G : env.SESSIONS).idFromName(`${owner}:${sessionId}`).toString(), stringifyJson(session), await sha256hex(canonical(pinned)), at, at, session.runtime_profile, owner, limits.max_concurrent_sessions).first();
  if (!result) {
    const raced = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, sessionId).first<{ config_snapshot_json: string }>();
    if (!raced) throw new HttpError(429, 'session_limit', "Your plan's session limit has been reached");
    return ensureSession(env, owner, agentId, sessionId, seed);
  }
  const initialized = await forwardSession(env, session, '/init', seed ? { record: session, inherited: seed } : session);
  if (!initialized.ok) throw new HttpError(initialized.status, 'session_initialization_failed', await initialized.text());
  return session;
}
export async function pinAgent(env: Env, owner: string, agent: Value): Promise<Value> {
  return { agent_revision: agent.revision ?? 1, model: agent.model, instructions: agent.instructions ?? '', tools: await resolveTools(agent.tools ?? [], agent.workspace ?? false), skills: await resolveSkills(env, owner, agent.skills ?? []), compaction_percent: agent.compaction_percent ?? 80, workspace: agent.workspace ?? false, ...(agent.model.protocol === 'responses' ? { prompt_layout: 'append_only_v1' } : {}), ...(Object.keys(agent.tool_services ?? {}).length ? { tool_services: agent.tool_services } : {}) };
}
function identity(response: Response, route: Route): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Agents-Session', route.session_id); headers.set('X-Agents-Response', route.id);
  return new Response(response.body, { status: response.status, headers });
}
function validate(input: Value): void {
  validateResponseControls(input);
  validateClientRequest(normalizeResponseControls(input));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid_request_error', 'Request body must be an object');
  if (typeof input.model !== 'string' || !input.model) throw new HttpError(400, 'invalid_request_error', 'model must identify an agent');
  if (input.input !== undefined && typeof input.input !== 'string' && !Array.isArray(input.input)) throw new HttpError(400, 'invalid_request_error', 'input must be text or an array of items');
  if (input.max_tool_calls !== undefined && (!Number.isSafeInteger(input.max_tool_calls) || input.max_tool_calls < 0)) throw new HttpError(400, 'invalid_request_error', 'max_tool_calls must be nonnegative');
  if (input.max_output_tokens !== undefined && (!Number.isSafeInteger(input.max_output_tokens) || input.max_output_tokens < 1)) throw new HttpError(400, 'invalid_request_error', 'max_output_tokens must be positive');
  for (const key of ['stream', 'background', 'store', 'parallel_tool_calls']) if (input[key] != null && typeof input[key] !== 'boolean') throw new HttpError(400, 'invalid_request_error', `${key} must be boolean`);
  if (input.conversation && input.previous_response_id) throw new HttpError(400, 'invalid_request_error', 'conversation and previous_response_id cannot be combined');
  if (input.conversation && !(typeof input.conversation === 'string' || typeof input.conversation.id === 'string')) throw new HttpError(400, 'invalid_request_error', 'conversation must identify a conversation');

}
export async function responses(req: Request, env: Env, principal: Principal, _ctx: ExecutionContext, execution: ExecutionContextOptions = {}): Promise<Response | undefined> {
  const url = new URL(req.url), path = url.pathname, owner = principal.account_id;
  if (path.replace(/\/+$/, '') === '/v1/chat/completions' && req.method === 'POST') {
    const body = await readManagementBody(req);
    if (!isObject(body) || typeof body.model !== 'string' || (Object.hasOwn(body, 'stream') && typeof body.stream !== 'boolean')) return invalidMessageBody();
    const messages = userMessages(messageFields(body.messages));
    if (Object.keys(body).some(key => !['model', 'messages', 'stream', 'stream_options', 'user', 'metadata', 'store'].includes(key))) {
      invalidRequest('Generation parameters, tools, and instructions are pinned by the agent configuration');
    }
    const selected = req.headers.get('X-Agents-Session');
    const session = selected ? await getSession(env, owner, selected) : await ensureSession(env, owner, body.model);
    if (session.agent_id !== body.model) invalidRequest('Session does not belong to the requested agent');
    return forwardChat(req, env, session, { messages, stream: body.stream ?? false, idempotency_key: req.headers.get('Idempotency-Key') });
  }
  if (!path.startsWith('/v1/responses')) return undefined;
  if (path === '/v1/responses/compact' || path === '/v1/responses/input_tokens') return undefined;
  if (path === '/v1/responses') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    if (hasResponseQuery(url)) throw new HttpError(400, 'invalid_request_error', 'Responses creation does not accept query parameters');
    const body = await readJson<Value>(req), selected = req.headers.get('X-Agents-Session');
    let previous: Route | null = null;
    if (body.previous_response_id) {
      previous = await env.DB.prepare('SELECT id,session_id,agent_id,request_hash FROM response_routes WHERE account_id=? AND id=?').bind(owner, body.previous_response_id).first<Route>();
      if (!previous) throw new HttpError(404, 'not_found', 'Response not found');
      body.model ??= previous.agent_id;
      if (selected && selected !== previous.session_id) throw new HttpError(400, 'invalid_request_error', 'The session does not contain the previous response');
    }
    validate(body);
    validateAttachments(body.input);
    let preparedCode: Value;
    const configRow = await env.DB.prepare('SELECT config_json FROM agents WHERE account_id=? AND id=? AND deleted_at IS NULL').bind(owner, body.model).first<{ config_json: string }>();
    const replayKey = req.headers.get('Idempotency-Key');
    const existingIdentity = replayKey ? await env.DB.prepare('SELECT id FROM response_routes WHERE account_id=? AND idempotency_hash=?').bind(owner, await sha256hex(replayKey)).first() : null;
    if (configRow && !existingIdentity) {
      const agent = parseJson<Value>(configRow.config_json), context = { env, owner, agent };
      validateClientProvider(body, agent.model, (await providerConfig(env, owner, agent.model)).protocol);
      programmaticDefinitions(context, body.tools ?? []);
      await prepareFileSearchTool(context, body.tools ?? []);
      if (Array.isArray(body.input) && body.input.some((item: Value) => ['reasoning', 'item_reference', 'compaction'].includes(item.type))) {
        const inherited = previous && previous.agent_id === body.model ? (await getSession(env, owner, previous.session_id)).pinned : selected ? (await getSession(env, owner, selected)).pinned : await pinAgent(env, owner, agent);
        const target = await providerConfig(env, owner, inherited.model), native = await createNativeItemContext(owner, body.model, inherited, { ...target, model: inherited.model.model });
        try { const expanded = await expandCompactionContext(env, owner, body.model, await pinnedHash(inherited), body.input); await resolveNativeInput(env, native, expanded.items); }
        catch (error) { if (invalidNativeItemLookup(error)) throw new HttpError(400, 'unresolved_native_item'); throw error; }
      }
      for (const tool of body.tools ?? []) { if (tool.type === 'image_generation') await prepareImageTool(context, tool); if (tool.type === 'code_interpreter') preparedCode = await prepareCodeTool(context, tool); }
    }
    const key = req.headers.get('Idempotency-Key');
    if (key !== null && !/^[\x21-\x7e]{1,256}$/.test(key)) throw new HttpError(400, 'invalid_request_error', 'Idempotency-Key must contain 1 to 256 visible ASCII characters');
    const keyHash = key === null ? null : await sha256hex(key), requestHash = await sha256hex(`${canonical(body)}\0${selected ?? ''}`);
    let route: Route = { id: id('resp'), session_id: previous?.session_id ?? selected ?? crypto.randomUUID(), agent_id: body.model, request_hash: requestHash };
    await env.DB.prepare('INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,idempotency_hash,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id,idempotency_hash) DO NOTHING').bind(route.id, owner, route.session_id, route.agent_id, route.request_hash, keyHash, now()).run();
    if (keyHash) route = (await env.DB.prepare('SELECT id,session_id,agent_id,request_hash FROM response_routes WHERE account_id=? AND idempotency_hash=?').bind(owner, keyHash).first<Route>())!;
    if (route.request_hash !== requestHash) throw new HttpError(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request');
    let conversationInput: Value;
    const conversationId = typeof body.conversation === 'string' ? body.conversation : body.conversation?.id;
    if (conversationId) {
      if (!await env.DB.prepare('SELECT id FROM conversation_routes WHERE account_id=? AND id=?').bind(owner, conversationId).first()) throw new HttpError(404, 'not_found', 'Conversation not found');
      const admission = await env.CONVERSATION_STATE.get(env.CONVERSATION_STATE.idFromName(`${owner}:${conversationId}`)).fetch('https://conversation/responses/admit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agents-Owner': owner }, body: stringifyJson({ response_id: route.id }) });
      if (!admission.ok) return identity(admission, route);
      conversationInput = await admission.json();
    }
    if (conversationInput?.predecessor_session_id && conversationInput.predecessor_agent_id === route.agent_id) {
      const donor = await getSession(env, owner, conversationInput.predecessor_session_id);
      const prior = await forwardSession(env, donor, `/responses/${conversationInput.predecessor_response_id}/branch-context`, { execution });
      if (prior.ok && (await prior.json<Value>()).programmatic_pause) { await env.DB.prepare('UPDATE response_routes SET session_id=? WHERE account_id=? AND id=? AND session_id=?').bind(donor.id, owner, route.id, route.session_id).run(); route.session_id = donor.id; }
    }
    const envelope = { response_id: route.id, request_hash: requestHash, request: body, conversation_input: conversationInput, execution, code_options: preparedCode?.options, traceparent: TraceContext.fromTraceparent(req.headers.get('traceparent')).traceparent() };
    if (existingIdentity) {
      const owned = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, route.session_id).first<{ config_snapshot_json: string }>();
      if (owned) {
        const replay = await forwardSession(env, parseJson<Value>(owned.config_snapshot_json), `/responses/${route.id}/replay`, envelope);
        if (replay.status !== 404) return identity(replay, route);
      }
    }
    let session: SessionRecord;
    let parentContext: Value;
    if (previous && route.session_id === previous.session_id) {
      const donor = await getSession(env, owner, previous.session_id);
      const snapshot = await forwardSession(env, donor, `/responses/${previous.id}/branch-context`, { execution, consumer_agent: route.agent_id });
      if (!snapshot.ok) return identity(snapshot, route);
      parentContext = await snapshot.json();
      if (!parentContext.is_head && !parentContext.programmatic_pause || parentContext.busy && !parentContext.programmatic_pause || route.agent_id !== previous.agent_id || donor.status === 'closed') {
        ({ route, session } = await forkSession(env, owner, route, donor, parentContext));
      } else session = donor;
    } else session = await ensureSession(env, owner, route.agent_id, route.session_id, preparedCode ? { runtime_profile: preparedCode.runtime_profile } : undefined);
    if (preparedCode && preparedCode.runtime_profile !== session.runtime_profile && !preparedCode.options?._executor_profile) throw new HttpError(400, 'code_memory_profile_mismatch');
    let result = await forwardSession(env, session, '/responses/create', envelope);
    if (result.status === 409 && previous && parentContext && route.session_id === previous.session_id) {
      const failure = await result.clone().json<Value>().catch(() => ({}));
      if (failure.error?.code === 'session_busy') {
        ({ route, session } = await forkSession(env, owner, route, session, parentContext));
        result = await forwardSession(env, session, '/responses/create', envelope);
      }
    }
    return identity(result, route);
  }
  const match = /^\/v1\/responses\/(resp_[A-Za-z0-9_-]+)(?:\/(cancel|input_items|events|steer))?$/.exec(path);
  if (!match || match[1]!.length > 128) throw new HttpError(404, 'not_found', 'Response not found');
  const action = match[2], method = req.method;
  if (!action) {
    if (method === 'GET') responseRetrieval(url.searchParams, false);
    else if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    else if (hasResponseQuery(url)) throw new HttpError(400, 'invalid_request_error', 'Responses deletion does not accept query parameters');
  } else if (action === 'input_items' || action === 'events') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    if (action === 'input_items') responseInputPage(url.searchParams);
    else responseRetrieval(url.searchParams, true);
  } else if (method !== 'POST' || action === 'cancel' && hasResponseQuery(url)) {
    throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  }
  const route = await env.DB.prepare('SELECT id,session_id,agent_id,request_hash FROM response_routes WHERE account_id=? AND id=?').bind(owner, match[1]).first<Route>();
  if (!route) throw new HttpError(404, 'not_found', 'Response not found');
  const session = await getSession(env, owner, route.session_id);
  return identity(await forwardSession(env, session, `/responses/${route.id}${match[2] ? `/${match[2]}` : ''}${url.search}`, undefined, req.method), route);
}

async function forkSession(env: Env, owner: string, route: Route, donor: SessionRecord, context: Value): Promise<{ route: Route; session: SessionRecord }> {
  if (context.response?.legacy_native_ready && route.agent_id !== donor.agent_id) throw new HttpError(409, 'legacy_branch_native_projection_pending');
  const digest = await sha256hex(`response-branch-v1\0${owner}\0${route.id}`);
  const childId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  await env.DB.prepare('UPDATE response_routes SET session_id=? WHERE account_id=? AND id=? AND session_id=?').bind(childId, owner, route.id, donor.id).run();
  const reserved = await env.DB.prepare('SELECT id,session_id,agent_id,request_hash FROM response_routes WHERE account_id=? AND id=?').bind(owner, route.id).first<Route>();
  if (!reserved) throw new HttpError(404, 'not_found');
  const sameAgent = reserved.agent_id === donor.agent_id;
  const seed: SessionSeed = { ...(sameAgent ? { pinned: context.pinned, configuration: context.configuration } : {}), runtime_profile: context.runtime_profile, workspace_snapshot: context.workspace_snapshot, workspace_branch: context.workspace_branch, messages: context.messages, journal: context.journal, response: context.response };
  const session = await ensureSession(env, owner, reserved.agent_id, reserved.session_id, seed);
  return { route: reserved, session };
}
