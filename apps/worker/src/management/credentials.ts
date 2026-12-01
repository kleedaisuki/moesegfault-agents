import { parseJson, stringifyJson, canonicalJson, cloneJson } from '../json.js';
import type { Env } from '../types.js';
import { HttpError, json, readJson, randomToken, sha256, seal, unseal, seconds, encoder } from '../util.js';
import type { JsonRecord } from './registry.js';
const legacy: Record<string, [string, string]> = { openrouter: ['https://openrouter.ai/api/v1', 'OpenRouter'], deepseek: ['https://api.deepseek.com', 'DeepSeek'] };
const fields = "id,name,CASE WHEN provider IN ('openrouter','deepseek') THEN provider ELSE protocol END AS provider,protocol,base_url,created_at,updated_at";
function invalid(_code = 'invalid_provider'): never { throw new HttpError(400, 'invalid_request_error', 'The credential request is invalid'); }
function authError(status: number, code: string): never { throw new HttpError(status, code, code, { type: 'authentication_error' }); }
function context(owner: string, id: string, provider: string): string { return `byok:${owner}:${legacy[provider] ? provider : id}`; }
function keyName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || encoder.encode(value.trim()).length > 100 || /\p{Cc}/u.test(value)) invalid('invalid_key_name');
  return value.trim();
}
export function normalizeBaseUrl(protocol: string, value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value || /\p{Cc}/u.test(value)) invalid();
  let url: URL;
  try { url = new URL(value); } catch { return invalid(); }
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !host.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[') || /(^|\.)(localhost|local|internal|home|lan|test|invalid)$/.test(host) || host === 'metadata.google') invalid();
  let path = url.pathname.replace(/\/+$/, '');
  if (protocol === 'anthropic' && !path.endsWith('/v1')) path += '/v1';
  url.pathname = path;
  return url.href.replace(/\/+$/, '');
}
export async function providerCredential(env: Env, owner: string, id: string): Promise<{ protocol: string; base_url: string; api_key: string }> {
  const row = await env.DB.prepare('SELECT id,provider,protocol,base_url,key_encrypted FROM provider_keys WHERE account_id=? AND id=?').bind(owner, id).first<JsonRecord>();
  if (!row) throw new HttpError(404, 'provider_key_not_found', 'Provider credential not found');
  return { protocol: row.protocol, base_url: normalizeBaseUrl(row.protocol, row.base_url), api_key: await unseal(env.DATA_ENCRYPTION_KEY, context(owner, row.id, row.provider), row.key_encrypted) };
}
export async function apiKeys(req: Request, env: Env, owner: string, id?: string): Promise<Response> {
  if (req.method === 'GET' && !id) return json({ data: (await env.DB.prepare('SELECT id,name,key_prefix AS prefix,created_at,last_used_at FROM api_keys WHERE account_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 100').bind(owner).all()).results });
  if (req.method === 'DELETE' && id) {
    await env.DB.prepare('UPDATE api_keys SET revoked_at=? WHERE account_id=? AND id=? AND revoked_at IS NULL').bind(seconds(), owner, id).run();
    return json({ ok: true });
  }
  if (req.method !== 'POST' || id) authError(404, 'not_found');
  const input = await readJson<JsonRecord>(req, 16384);
  if (typeof input.name !== 'string' || !input.name.trim() || encoder.encode(input.name.trim()).length > 100) invalid('invalid_key_name');
  const name = input.name.trim();
  id = `key_${randomToken()}`;
  const key = `mag_${randomToken()}`, prefix = key.slice(0, 12);
  const inserted = await env.DB.prepare('INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT COUNT(*) FROM api_keys WHERE account_id=?2 AND revoked_at IS NULL)<100 RETURNING id').bind(id, owner, name, await sha256(key), prefix, seconds()).first();
  if (!inserted) authError(409, 'api_key_limit');
  return json({ id, name, key, prefix }, 201);
}
export async function providerKeys(req: Request, env: Env, owner: string, id?: string): Promise<Response> {
  if (id && !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) invalid('invalid_key_id');
  if (req.method === 'GET' && !id) return json({ data: (await env.DB.prepare(`SELECT ${fields} FROM provider_keys WHERE account_id=? ORDER BY created_at,id`).bind(owner).all()).results });
  if (req.method === 'DELETE' && id) {
    await env.DB.prepare(`DELETE FROM provider_keys WHERE account_id=? AND ${legacy[id] ? 'provider' : 'id'}=?`).bind(owner, id).run();
    return json({ ok: true });
  }
  const create = req.method === 'POST' && !id;
  if (!create && !(req.method === 'PUT' && id)) authError(404, 'not_found');
  const input = await readJson<JsonRecord>(req, 32768);
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['name', 'protocol', 'base_url', 'api_key'].includes(k)) || typeof input.api_key !== 'string' || !input.api_key.trim() || encoder.encode(input.api_key).length > 16384 || /\p{Cc}/u.test(input.api_key)) invalid('invalid_provider_key');
  const vendor = id && legacy[id] ? id : undefined;
  const existing = !create && !vendor ? await env.DB.prepare('SELECT * FROM provider_keys WHERE account_id=? AND id=?').bind(owner, id!).first<JsonRecord>() : null;
  if (!create && !vendor && !existing) throw new HttpError(404, 'provider_key_not_found', 'Provider credential not found');
  const protocol = input.protocol ?? existing?.protocol ?? (vendor ? 'openai' : undefined);
  if (!['openai', 'anthropic'].includes(protocol)) invalid();
  const baseUrl = normalizeBaseUrl(protocol, input.base_url ?? existing?.base_url ?? (vendor ? legacy[vendor][0] : undefined));
  if (vendor && (protocol !== 'openai' || baseUrl !== legacy[vendor][0])) invalid();
  if (existing && (protocol !== existing.protocol || baseUrl !== normalizeBaseUrl(existing.protocol, existing.base_url))) throw new HttpError(409, 'credential_route_immutable', 'Create a new credential to change its protocol or base URL');
  const name = keyName(input.name ?? existing?.name ?? (vendor ? legacy[vendor][1] : `${protocol} · ${new URL(baseUrl).hostname.slice(0, 80)}`));
  const storedId = create || vendor ? `cred_${randomToken()}` : id!;
  const provider = vendor ?? existing?.provider ?? storedId;
  const encrypted = await seal(env.DATA_ENCRYPTION_KEY, context(owner, storedId, provider), input.api_key);
  const time = seconds();
  let row: unknown;
  if (existing) row = await env.DB.prepare(`UPDATE provider_keys SET protocol=?3,base_url=?4,name=?5,key_encrypted=?6,key_version=key_version+1,updated_at=?7 WHERE account_id=?1 AND id=?2 RETURNING ${fields}`).bind(owner, id!, protocol, baseUrl, name, encrypted, time).first();
  else row = await env.DB.prepare(`INSERT INTO provider_keys(id,account_id,provider,protocol,base_url,name,key_encrypted,created_at,updated_at) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?8 WHERE (SELECT COUNT(*) FROM provider_keys WHERE account_id=?2)<100 ${vendor ? 'OR EXISTS(SELECT 1 FROM provider_keys WHERE account_id=?2 AND provider=?3)' : ''} ON CONFLICT(account_id,provider) DO UPDATE SET protocol=excluded.protocol,base_url=excluded.base_url,name=excluded.name,key_encrypted=excluded.key_encrypted,key_version=provider_keys.key_version+1,updated_at=excluded.updated_at RETURNING ${fields}`).bind(storedId, owner, provider, protocol, baseUrl, name, encrypted, time).first();
  if (!row) authError(409, 'provider_key_limit');
  return json(row, create ? 201 : 200);
}
