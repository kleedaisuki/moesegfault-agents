import type { Env } from '../types.js';
import { HttpError, sha256 } from '../util.js';

export const seconds = (): number => Math.floor(Date.now() / 1000);
export const encode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const decode = (wire: string): Uint8Array => Uint8Array.from(atob(wire.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
export const randomToken = (): string => encode(crypto.getRandomValues(new Uint8Array(32)));
const encoder = new TextEncoder();
export const constantEqual = (left: string, right: string): boolean => {
  const a = encoder.encode(left), b = encoder.encode(right);
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
};
export interface Discovery {
  issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string;
  end_session_endpoint: string; revocation_endpoint: string; code_challenge_methods_supported: string[];
}
export interface Claims {
  iss: string; sub: string; aud: string | string[]; exp: number; iat: number;
  token_use: string; nonce?: string; scope?: string; nbf?: number;
}
interface Metadata { discovery: Discovery; jwks: { keys: JsonWebKeyWithMetadata[] }; fetched: number; refreshed: number }
interface JsonWebKeyWithMetadata extends JsonWebKey { kid?: string; alg?: string; use?: string }
const cache = new Map<string, Metadata>();
const inflight = new Map<string, Promise<Metadata>>();
const failed = (): HttpError => new HttpError(401, 'authentication_error', 'A valid access token or API key is required');

function validateDiscovery(discovery: Discovery, issuer: string): void {
  const expected = new URL(issuer);
  if (discovery.issuer !== issuer || expected.protocol !== 'https:' || expected.username || expected.password || !discovery.code_challenge_methods_supported?.includes('S256')) throw new HttpError(503, 'identity_unavailable');
  for (const wire of [discovery.authorization_endpoint, discovery.token_endpoint, discovery.jwks_uri, discovery.end_session_endpoint, discovery.revocation_endpoint]) {
    const endpoint = new URL(wire);
    if (endpoint.origin !== expected.origin || endpoint.hash || endpoint.username || endpoint.password) throw new HttpError(503, 'identity_unavailable');
  }
}
async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  console.log(JSON.stringify({ event: response.ok ? 'provider.completed' : 'provider.failed', provider: 'identity', phase: 'metadata', status: response.status, request_id: response.headers.get('x-moesegfault-correlation-id') }));
  if (response.status !== 200) throw new HttpError(503, 'identity_unavailable');
  return response.json<T>();
}
export async function metadata(env: Env, refresh = false): Promise<Metadata> {
  const issuer = String(env.IDENTITY_ISSUER), current = cache.get(issuer), time = seconds();
  if (current && current.fetched + 300 > time && (!refresh || current.refreshed + 30 > time)) return current;
  const pending = inflight.get(issuer);
  if (pending) return pending;
  if (current) current.refreshed = time;
  const operation = (async (): Promise<Metadata> => {
    const discovery = await getJson<Discovery>(`${issuer}/.well-known/openid-configuration`);
    validateDiscovery(discovery, issuer);
    const jwks = await getJson<Metadata['jwks']>(discovery.jwks_uri);
    const result = { discovery, jwks, fetched: time, refreshed: time };
    cache.set(issuer, result);
    return result;
  })();
  inflight.set(issuer, operation);
  try { return await operation; } finally { inflight.delete(issuer); }
}
async function verify(wire: string, meta: Metadata, audience: string, nonce?: string): Promise<Claims> {
  const parts = wire.split('.');
  if (parts.length !== 3) throw failed();
  const header = JSON.parse(new TextDecoder().decode(decode(parts[0]!))) as { alg?: string; kid?: string; jku?: unknown; jwk?: unknown; x5u?: unknown };
  if (header.alg !== 'RS256' || !header.kid || header.jku !== undefined || header.jwk !== undefined || header.x5u !== undefined) throw failed();
  const jwk = meta.jwks.keys.find(key => key.kid === header.kid);
  if (!jwk || jwk.kty !== 'RSA' || jwk.alg !== 'RS256' || (jwk.use !== undefined && jwk.use !== 'sig') || (jwk.key_ops !== undefined && !jwk.key_ops.includes('verify'))) throw failed();
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(parts[2]!), encoder.encode(`${parts[0]}.${parts[1]}`))) throw failed();
  const claims = JSON.parse(new TextDecoder().decode(decode(parts[1]!))) as Claims;
  const matches = claims.aud === audience || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === audience);
  const time = seconds();
  if (claims.iss !== meta.discovery.issuer || !matches || typeof claims.sub !== 'string' || !claims.sub || !Number.isInteger(claims.exp) || !Number.isInteger(claims.iat) || claims.exp <= time - 30 || claims.iat > time + 30 || (claims.nbf != null && (!Number.isInteger(claims.nbf) || claims.nbf > time + 30)) || claims.exp <= claims.iat || claims.token_use !== (nonce === undefined ? 'access' : 'id')) throw failed();
  if (nonce !== undefined ? !constantEqual(claims.nonce ?? '', nonce) : !claims.scope?.split(/\s+/).includes('openid')) throw failed();
  return claims;
}
export async function verifyToken(env: Env, wire: string, audience: string, nonce?: string): Promise<Claims> {
  try { return await verify(wire, await metadata(env), audience, nonce); }
  catch { try { return await verify(wire, await metadata(env, true), audience, nonce); } catch { throw failed(); } }
}
export async function clientAssertion(env: Env, endpoint: string): Promise<string> {
  const jwk = JSON.parse(String(env.IDENTITY_CLIENT_PRIVATE_JWK)) as JsonWebKeyWithMetadata;
  const endpointUrl = new URL(endpoint);
  const client = String(env.IDENTITY_WEB_CLIENT_ID), time = seconds();
  const bounded = (value: unknown, max: number): boolean => typeof value === 'string' && value.length > 0 && encoder.encode(value).length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(value);
  const coordinate = (value: unknown): boolean => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) && decode(value).length === 32 && encode(decode(value)) === value;
  const operations = jwk.key_ops;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.alg !== 'ES256' || !coordinate(jwk.d) || !coordinate(jwk.x) || !coordinate(jwk.y) || !bounded(jwk.kid, 128) || !bounded(client, 256) || (jwk.use !== undefined && jwk.use !== 'sig') || (jwk.ext !== undefined && typeof jwk.ext !== 'boolean') || (operations !== undefined && (!Array.isArray(operations) || !operations.includes('sign') || operations.some(op => !['sign', 'verify'].includes(op)) || new Set(operations).size !== operations.length)) || endpointUrl.protocol !== 'https:' || endpointUrl.username || endpointUrl.password || endpointUrl.hash || time < 0) throw new HttpError(503, 'identity_crypto_failed');
  const header = encode(encoder.encode(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: jwk.kid })));
  const claims = encode(encoder.encode(JSON.stringify({ iss: client, sub: client, aud: endpoint, iat: time, exp: time + 120, jti: randomToken() })));
  const signing = `${header}.${claims}`;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signing));
  return `${signing}.${encode(new Uint8Array(signature))}`;
}
export async function oauthForm(env: Env, endpoint: string, fields: Record<string, string>): Promise<Response> {
  const meta = await metadata(env);
  const body = new URLSearchParams({ ...fields, client_id: String(env.IDENTITY_WEB_CLIENT_ID), client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: await clientAssertion(env, meta.discovery.token_endpoint) });
  const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  console.log(JSON.stringify({ event: response.ok ? 'provider.completed' : 'provider.failed', provider: 'identity', phase: fields.grant_type ?? 'revocation', status: response.status, request_id: response.headers.get('x-moesegfault-correlation-id') }));
  return response;
}
export const safeReturn = (path: string): boolean => path.startsWith('/') && !path.startsWith('//') && !/[\\\x00-\x1f\x7f-\x9f]/.test(path) && !/%2f|%5c/i.test(path) && new TextEncoder().encode(path).length <= 2048;
export async function authorizationUrl(env: Env, tx: { state: string; nonce: string; verifier: string }): Promise<URL> {
  const url = new URL((await metadata(env)).discovery.authorization_endpoint);
  const params: Record<string, string> = { response_type: 'code', client_id: String(env.IDENTITY_WEB_CLIENT_ID), redirect_uri: String(env.IDENTITY_REDIRECT_URI), scope: 'openid profile offline_access', state: tx.state, nonce: tx.nonce, code_challenge: await sha256(tx.verifier), code_challenge_method: 'S256' };
  for (const [key, value] of Object.entries(params)) url.searchParams.append(key, value);
  return url;
}
