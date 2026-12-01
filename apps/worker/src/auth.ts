import type { Env, Principal } from './types.js';
import { HttpError, json, readJson, seal, sha256, unseal } from './util.js';
import { ensureAllowance } from './billing.js';
import { authorizationUrl, constantEqual, metadata, oauthForm, randomToken, safeReturn, seconds, verifyToken } from './auth/oidc.js';

const SESSION_COOKIE = '__Host-magents_session';
const LOGIN_COOKIE = '__Host-magents_login';
const SESSION_SECONDS = 14 * 86400;
interface SessionSecrets { csrf_token: string; oauth: Tokens; access_expires_at: number }
interface Tokens { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; [key: string]: unknown }
interface BrowserSession { account_id: string; tokens_encrypted: string; csrf_hash: string; expires_at: number }
interface LoginTransaction { state: string; nonce: string; verifier: string; issuer: string; return_to: string; expires_at: number; browser_binding: string }
const failure = (): HttpError => new HttpError(401, 'authentication_error', 'A valid access token or API key is required');
function cookie(req: Request, name: string): string | undefined {
  return req.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) || undefined;
}
const cookieWire = (name: string, token: string, age: number): string => `${name}=${token}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
function secure(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
const redirect = (url: string | URL): Response => secure(new Response(null, { status: 302, headers: { Location: String(url) } }));
const authError = (code: string, status: number): Response => secure(json({ error: { code, message: code, type: 'authentication_error' } }, status));

async function ensureAccount(env: Env, issuer: string, subject: string): Promise<string> {
  const lookup = (): D1PreparedStatement => env.DB.prepare('SELECT a.id FROM accounts a JOIN usage_accounts u ON u.account_id=a.id WHERE a.issuer=?1 AND a.subject=?2').bind(issuer, subject);
  const existing = await lookup().first<{ id: string }>();
  if (existing) return existing.id;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?1,?2,?3,?4,?4) ON CONFLICT(issuer,subject) DO NOTHING').bind(`acct_${randomToken()}`, issuer, subject, seconds()),
    env.DB.prepare('INSERT INTO usage_accounts(account_id,updated_at) SELECT id,?3 FROM accounts WHERE issuer=?1 AND subject=?2 ON CONFLICT(account_id) DO NOTHING').bind(issuer, subject, seconds()),
  ]);
  const account = await lookup().first<{ id: string }>();
  if (!account) throw new HttpError(500, 'account_failed');
  return account.id;
}
export async function fetchSubscriptions(env: Env, account: string, accessToken: string, force = false): Promise<boolean> {
  if (!env.BILLING_API_ORIGIN) return false;
  const origin = env.BILLING_API_ORIGIN;
  const expected = env.IDENTITY_ISSUER === 'https://identity-staging.moesegfault.dev' ? 'https://billing-staging.moesegfault.dev' : 'https://billing.moesegfault.dev';
  if (origin !== expected) throw new HttpError(503, 'billing_environment_mismatch');
  if (!force && await env.DB.prepare("SELECT fetched_at FROM subscription_snapshots WHERE account_id=?1 AND product_id='agents' AND fetched_at>?2").bind(account, seconds() - 60).first()) return true;
  const response = await fetch(`${origin}/v1/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
  console.log(JSON.stringify({ event: response.ok ? 'provider.completed' : 'provider.failed', provider: 'billing', phase: 'subscription', status: response.status, request_id: response.headers.get('x-moesegfault-correlation-id') }));
  if (response.status !== 200) return false;
  const profile = await response.json<{ subscriptions: Array<{ product_id: string; [key: string]: unknown }> }>();
  if (!Array.isArray(profile.subscriptions)) throw new HttpError(502, 'billing_invalid_response');
  const relevant = profile.subscriptions.filter(subscription => subscription.product_id === 'agents');
  await env.DB.prepare("INSERT INTO subscription_snapshots(account_id,product_id,subscription_json,fetched_at,valid_until) VALUES(?1,'agents',?2,?3,?4) ON CONFLICT(account_id,product_id) DO UPDATE SET subscription_json=excluded.subscription_json,fetched_at=excluded.fetched_at,valid_until=excluded.valid_until").bind(account, JSON.stringify(relevant), seconds(), seconds() + 300).run();
  return true;
}
async function synchronizeSubscription(env: Env, account: string, accessToken: string): Promise<void> {
  await fetchSubscriptions(env, account, accessToken);
  await ensureAllowance(env, account);
}
export async function authenticate(req: Request, env: Env): Promise<Principal> {
  const authorization = req.headers.get('Authorization');
  if (authorization?.startsWith('Bearer ')) {
    const bearer = authorization.slice(7);
    if (bearer.startsWith('mag_')) {
      const hash = await sha256(bearer), usedAt = seconds();
      const row = await env.DB.prepare('SELECT account_id,last_used_at FROM api_keys WHERE key_hash=?1 AND revoked_at IS NULL').bind(hash).first<{ account_id: string; last_used_at: number | null }>();
      if (!row) throw failure();
      if (row.last_used_at === null || row.last_used_at <= usedAt - 300) await env.DB.prepare('UPDATE api_keys SET last_used_at=?1 WHERE key_hash=?2 AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at<=?3)').bind(usedAt, hash, usedAt - 300).run();
      return { account_id: row.account_id, via_api_key: true, billing_refresh_failed: false };
    }
    const claims = await verifyToken(env, bearer, env.IDENTITY_NATIVE_CLIENT_ID);
    const account = await ensureAccount(env, claims.iss, claims.sub);
    await synchronizeSubscription(env, account, bearer);
    return { account_id: account, via_api_key: false, billing_refresh_failed: false };
  }
  const token = cookie(req, SESSION_COOKIE);
  if (!token) throw failure();
  const hash = await sha256(token), stub = env.AUTH_SESSIONS.get(env.AUTH_SESSIONS.idFromName(hash));
  const response = await stub.fetch('https://auth-session.internal/session', { method: 'POST', body: JSON.stringify({ token_hash: hash, refresh_billing: req.method === 'GET' && new URL(req.url).pathname === '/billing/return' }) });
  if (response.status !== 200) throw failure();
  const session = await response.json<{ account_id: string; csrf_token: string; billing_refresh_failed: boolean }>();
  if (!session.account_id || !session.csrf_token) throw failure();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && (req.headers.get('Origin') !== env.APP_ORIGIN || !constantEqual(req.headers.get('X-CSRF-Token') ?? '', session.csrf_token))) throw new HttpError(403, 'csrf_failed');
  return { ...session, via_api_key: false };
}
async function login(req: Request, env: Env): Promise<Response> {
  const returnTo = new URL(req.url).searchParams.get('return_to') ?? '/';
  if (!safeReturn(returnTo)) throw new HttpError(400, 'invalid_callback');
  const tx: LoginTransaction = { state: randomToken(), nonce: randomToken(), verifier: randomToken(), browser_binding: randomToken(), issuer: env.IDENTITY_ISSUER, return_to: returnTo, expires_at: seconds() + 300 };
  const location = await authorizationUrl(env, tx), hash = await sha256(tx.state);
  const encrypted = await seal(env.DATA_ENCRYPTION_KEY, `login:${hash}`, JSON.stringify(tx));
  await env.DB.prepare('INSERT INTO oidc_transactions(state_hash,payload_encrypted,expires_at,created_at) VALUES(?1,?2,?3,?4)').bind(hash, encrypted, tx.expires_at, seconds()).run();
  const response = redirect(location);
  response.headers.append('Set-Cookie', cookieWire(LOGIN_COOKIE, tx.browser_binding, 300));
  return response;
}
async function callback(req: Request, env: Env): Promise<Response> {
  const params = new URL(req.url).searchParams, state = params.get('state');
  if (!state) throw new HttpError(400, 'invalid_callback');
  const hash = await sha256(state);
  const row = await env.DB.prepare('DELETE FROM oidc_transactions WHERE state_hash=?1 AND expires_at>?2 RETURNING payload_encrypted').bind(hash, seconds()).first<{ payload_encrypted: string }>();
  if (!row) throw new HttpError(400, 'invalid_callback');
  const tx = JSON.parse(await unseal(env.DATA_ENCRYPTION_KEY, `login:${hash}`, row.payload_encrypted)) as LoginTransaction;
  if (tx.expires_at <= seconds() || !constantEqual(tx.state, state) || tx.issuer !== params.get('iss') || !constantEqual(tx.browser_binding, cookie(req, LOGIN_COOKIE) ?? '')) throw new HttpError(400, 'invalid_callback');
  if (params.has('error')) return authError('login_denied', 401);
  const code = params.get('code');
  if (!code) throw new HttpError(400, 'invalid_callback');
  const meta = await metadata(env);
  const exchange = await oauthForm(env, meta.discovery.token_endpoint, { grant_type: 'authorization_code', code, redirect_uri: env.IDENTITY_REDIRECT_URI, code_verifier: tx.verifier });
  if (exchange.status !== 200) return authError('code_exchange_failed', 401);
  const tokens = await exchange.json<Tokens>();
  if (!tokens.id_token || !tokens.access_token) throw new HttpError(400, 'invalid_callback');
  const claims = await verifyToken(env, tokens.id_token, env.IDENTITY_WEB_CLIENT_ID, tx.nonce);
  const account = await ensureAccount(env, claims.iss, claims.sub);
  await synchronizeSubscription(env, account, tokens.access_token);
  const token = randomToken(), csrf = randomToken(), tokenHash = await sha256(token), expires = seconds() + SESSION_SECONDS;
  const secrets: SessionSecrets = { csrf_token: csrf, oauth: tokens, access_expires_at: seconds() + Math.min(tokens.expires_in ?? 300, 3600) };
  const encrypted = await seal(env.DATA_ENCRYPTION_KEY, `session:${tokenHash}`, JSON.stringify(secrets));
  await env.DB.prepare('INSERT INTO browser_sessions(token_hash,account_id,tokens_encrypted,csrf_hash,expires_at,created_at) VALUES(?1,?2,?3,?4,?5,?6)').bind(tokenHash, account, encrypted, await sha256(csrf), expires, seconds()).run();
  const response = redirect(`${env.APP_ORIGIN}${tx.return_to}`);
  response.headers.append('Set-Cookie', cookieWire(SESSION_COOKIE, token, expires - seconds()));
  response.headers.append('Set-Cookie', cookieWire(LOGIN_COOKIE, '', 0));
  return response;
}
async function logout(req: Request, env: Env): Promise<Response> {
  if (req.headers.get('Origin') !== env.APP_ORIGIN) return authError('csrf_failed', 403);
  const token = cookie(req, SESSION_COOKIE);
  if (token) {
    const hash = await sha256(token);
    const row = await env.DB.prepare('SELECT csrf_hash FROM browser_sessions WHERE token_hash=?1').bind(hash).first<{ csrf_hash: string }>();
    if (row && !constantEqual(await sha256(req.headers.get('X-CSRF-Token') ?? ''), row.csrf_hash)) return authError('csrf_failed', 403);
    try { await env.AUTH_SESSIONS.get(env.AUTH_SESSIONS.idFromName(hash)).fetch('https://auth-session.internal/logout', { method: 'POST', body: JSON.stringify({ token_hash: hash }) }); } catch (error) { console.warn(JSON.stringify({ event: 'auth.logout_revoke_failed', error: String(error) })); }
    await env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash=?1').bind(hash).run();
  }
  const response = secure(json({ ok: true }));
  response.headers.append('Set-Cookie', cookieWire(SESSION_COOKIE, '', 0));
  return response;
}
async function billingReturn(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET') return authError('not_found', 404);
  const signIn = (): Response => redirect(`${env.APP_ORIGIN}/auth/login?return_to=%2Fbilling%2Freturn`);
  if (!cookie(req, SESSION_COOKIE)) return signIn();
  let principal: Principal;
  try { principal = await authenticate(req, env); } catch { return signIn(); }
  if (!principal.csrf_token) return authError('browser_session_required', 403);
  return redirect(`${env.APP_ORIGIN}${principal.billing_refresh_failed ? '/?billing_refresh=failed#usage' : '/#usage'}`);
}
export async function authRoutes(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response | undefined> {
  const path = new URL(req.url).pathname;
  if (path === '/billing/return') return billingReturn(req, env);
  if (!path.startsWith('/auth/')) return undefined;
  if (req.method === 'GET' && path === '/auth/config') return secure(json({ issuer: env.IDENTITY_ISSUER, native_client_id: env.IDENTITY_NATIVE_CLIENT_ID, native_redirect_uri: env.IDENTITY_NATIVE_REDIRECT_URI }));
  if (req.method === 'GET' && path === '/auth/login') return login(req, env);
  if (req.method === 'GET' && path === '/auth/callback') return callback(req, env);
  if (req.method === 'POST' && path === '/auth/logout') return logout(req, env);
  return authError('not_found', 404);
}
async function refreshOauth(env: Env, account: string, previous: Tokens): Promise<Tokens> {
  if (!previous.refresh_token) throw failure();
  const meta = await metadata(env);
  const response = await oauthForm(env, meta.discovery.token_endpoint, { grant_type: 'refresh_token', refresh_token: previous.refresh_token });
  if (response.status !== 200) throw failure();
  const tokens = await response.json<Tokens>();
  if (!tokens.refresh_token || constantEqual(tokens.refresh_token, previous.refresh_token) || !tokens.access_token) throw failure();
  const claims = await verifyToken(env, tokens.access_token, env.IDENTITY_WEB_CLIENT_ID);
  const owner = await env.DB.prepare('SELECT id FROM accounts WHERE id=?1 AND issuer=?2 AND subject=?3').bind(account, claims.iss, claims.sub).first();
  if (!owner) throw failure();
  await synchronizeSubscription(env, account, tokens.access_token);
  return tokens;
}
export class AuthSession {
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}
  async fetch(req: Request): Promise<Response> {
    return this.state.blockConcurrencyWhile(async () => {
      try { return await this.sessionRequest(req); }
      catch (error) { console.warn(JSON.stringify({ event: 'auth.session_failed', error: String(error) })); return authError('session_expired', 401); }
    });
  }
  private async sessionRequest(req: Request): Promise<Response> {
    if (req.method !== 'POST') return authError('not_found', 404);
    const body = await readJson<{ token_hash: string; refresh_billing?: boolean }>(req, 16384), hash = body.token_hash;
    if (typeof hash !== 'string' || hash.length !== 43) throw failure();
    const row = await this.env.DB.prepare('SELECT account_id,tokens_encrypted,csrf_hash,expires_at FROM browser_sessions WHERE token_hash=?1 AND expires_at>?2').bind(hash, seconds()).first<BrowserSession>();
    if (!row) throw failure();
    const storage = this.state.storage;
    if (await storage.getAlarm() !== row.expires_at * 1000) { await storage.put('session_hash', hash); await storage.setAlarm(row.expires_at * 1000); }
    const secrets = JSON.parse(await unseal(this.env.DATA_ENCRYPTION_KEY, `session:${hash}`, row.tokens_encrypted)) as SessionSecrets;
    if (!constantEqual(await sha256(secrets.csrf_token), row.csrf_hash)) throw failure();
    const path = new URL(req.url).pathname;
    if (path === '/logout') {
      await this.env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash=?1').bind(hash).run();
      await storage.deleteAlarm(); await storage.deleteAll();
      try { if (secrets.oauth.refresh_token) await oauthForm(this.env, (await metadata(this.env)).discovery.revocation_endpoint, { token: secrets.oauth.refresh_token, token_type_hint: 'refresh_token' }); }
      catch (error) { console.warn(JSON.stringify({ event: 'auth.revocation_failed', error: String(error) })); }
      return json({ ok: true });
    }
    if (path !== '/session') return authError('not_found', 404);
    if (await storage.get<boolean>('refresh_inflight')) {
      await this.env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash=?1').bind(hash).run();
      await storage.delete('refresh_inflight');
      return authError('session_expired', 401);
    }
    if (secrets.access_expires_at <= seconds() + 30) {
      await storage.put('refresh_inflight', true);
      try {
        const tokens = await refreshOauth(this.env, row.account_id, secrets.oauth);
        secrets.oauth = tokens; secrets.access_expires_at = seconds() + Math.max(1, Math.min(tokens.expires_in ?? 300, 3600));
        const encrypted = await seal(this.env.DATA_ENCRYPTION_KEY, `session:${hash}`, JSON.stringify(secrets));
        await this.env.DB.prepare('UPDATE browser_sessions SET tokens_encrypted=?1,refresh_version=refresh_version+1 WHERE token_hash=?2').bind(encrypted, hash).run();
        await storage.delete('refresh_inflight');
      } catch (error) {
        await this.env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash=?1').bind(hash).run();
        await storage.delete('refresh_inflight');
        throw error;
      }
    }
    let failed = false;
    if (body.refresh_billing) {
      try { failed = !secrets.oauth.access_token || !await fetchSubscriptions(this.env, row.account_id, secrets.oauth.access_token, true); await ensureAllowance(this.env, row.account_id); }
      catch { failed = true; }
    }
    return json({ account_id: row.account_id, csrf_token: secrets.csrf_token, billing_refresh_failed: failed });
  }
  async alarm(): Promise<void> {
    const hash = await this.state.storage.get<string>('session_hash');
    if (hash) await this.env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash=?1 AND expires_at<=?2').bind(hash, seconds()).run();
    await this.state.storage.deleteAll();
  }
}
export async function cleanupAuth(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oidc_transactions WHERE state_hash IN (SELECT state_hash FROM oidc_transactions WHERE expires_at<=?1 LIMIT 500)').bind(seconds()),
    env.DB.prepare('DELETE FROM browser_sessions WHERE token_hash IN (SELECT token_hash FROM browser_sessions WHERE expires_at<=?1 LIMIT 500)').bind(seconds()),
    env.DB.prepare('DELETE FROM diagnostic_reports WHERE id IN (SELECT id FROM diagnostic_reports WHERE expires_at<=?1 LIMIT 500)').bind(seconds()),
  ]);
}
