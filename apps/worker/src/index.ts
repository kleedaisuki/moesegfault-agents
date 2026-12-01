import { reconcileVectorClocks } from './storage/vector-clock.js';
import { TraceContext, startSpan, emit, validatedBuildId } from './telemetry.js';
import type { Env } from './types.js';
import { authenticate, authRoutes, cleanupAuth } from './auth.js';
import { reconcileAttachmentPins } from './attachments.js';
import { cleanupImageReceipts } from './tools/image.js';
import { workspaceMaintenance } from './tools/maintenance.js';
import { reconcileStorage } from './billing.js';
import { management } from './management.js';
import { storage, storageMaintenance } from './storage.js';
import { responseWebSocket } from './websocket.js';
import { responses } from './responses.js';
import { auxiliary } from './auxiliary.js';
import { errorResponse, HttpError, json, sha256hex } from './util.js';

export { AuthSession } from './auth.js';
export { Session, Session4G } from './session.js';
export { ConversationState, FileIngest } from './storage.js';
export { ModelOperation } from './auxiliary.js';

async function limit(env: Env, binding: string, key: string): Promise<void> {
  const limiter = env[binding] as { limit(input: { key: string }): Promise<{ success: boolean }> } | undefined;
  if (!limiter) return;
  if (!(await limiter.limit({ key })).success) throw new HttpError(429, 'request_rate_exceeded', 'Too many requests; retry after the indicated delay');
}

async function dispatch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === '/healthz' && req.method === 'GET') return json({ status: 'ok', build_id: validatedBuildId(env.BUILD_ID) });
  const ip = req.headers.get('CF-Connecting-IP');
  if (ip) await limit(env, 'INGRESS_RATE_LIMITER', `ip:${await sha256hex(ip)}`);
  if (url.pathname.startsWith('/auth/') || url.pathname === '/billing/return') return await authRoutes(req, env, ctx) ?? json({ error: { code: 'not_found', message: 'Route not found', type: 'agents_error' } }, 404);
  if (!url.pathname.startsWith('/v1/')) {
    if (env.ASSETS) return env.ASSETS.fetch(req);
    throw new HttpError(404, 'not_found', 'Route not found');
  }
  const principal = await authenticate(req, env);
  await limit(env, 'ACCOUNT_RATE_LIMITER', principal.account_id);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) await limit(env, 'MUTATION_RATE_LIMITER', principal.account_id);
  return await responseWebSocket(req, env, principal, ctx)
    ?? await auxiliary(req, env, principal, ctx)
    ?? await management(req, env, principal, ctx)
    ?? await storage(req, env, principal, ctx)
    ?? await responses(req, env, principal, ctx)
    ?? json({ error: { code: 'not_found', message: 'Route not found', type: 'agents_error' } }, 404);
}


async function fetchHandler(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const started = Date.now(), trace = TraceContext.fromTraceparent(req.headers.get('traceparent')), origin = req.headers.get('Origin');
  const span = startSpan('agents.http', trace, ctx);
  const inbound = new Headers(req.headers); trace.inject(inbound);
  req = new Request(req, { headers: inbound });
  try {
  let response: Response;
  try {
    if (origin && origin !== env.ALLOWED_ORIGIN) throw new HttpError(403, 'origin_not_allowed', 'Origin is not allowed');
    response = req.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await dispatch(req, env, ctx);
  } catch (error) {
    span.fail(error instanceof HttpError ? error.code : 'internal_error');
    response = errorResponse(error);
    if (error instanceof HttpError && error.code === 'request_rate_exceeded') response.headers.set('Retry-After', '60');
  }
  const headers = new Headers(response.headers);
  trace.inject(headers);
  headers.set('Vary', 'Origin');
  if (/^\/(?:auth\/|billing\/return$|v1\/(?:account|api-keys|provider-keys|diagnostics)(?:\/|$))/.test(new URL(req.url).pathname)) headers.set('Referrer-Policy', 'no-referrer');
  const isEventStream = headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
  headers.set('Cache-Control', isEventStream ? 'no-store, no-transform' : 'no-store');
  if (origin && origin === env.ALLOWED_ORIGIN) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-CSRF-Token, X-Agents-Session, Idempotency-Key, X-Content-Sha256, If-None-Match, If-Range, Range, traceparent');
    headers.set('Access-Control-Expose-Headers', 'X-Agents-Session, X-Agents-Run, X-Agents-Response, X-Content-Sha256, Content-Length, Content-Disposition, Accept-Ranges, Content-Range, ETag, traceparent');
    headers.set('Access-Control-Max-Age', '600');
  }
  emit('request.completed', { trace_id: trace.trace_id, status: response.status, duration_ms: Date.now() - started });
  if (response.status === 101) {
    return new Response(null, { status: 101, headers, webSocket: response.webSocket });
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } finally { span.end(); }
}

async function scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  ctx.waitUntil((async () => {
    const steps: [string, () => Promise<unknown>][] = [
      ['auth.cleanup', () => cleanupAuth(env)],
      ['storage.reconciliation', () => reconcileStorage(env)],
      ['file_search.storage_clock', () => reconcileVectorClocks(env)],
      ['storage.maintenance', () => storageMaintenance(env)],
      ['workspace.maintenance', () => workspaceMaintenance(env)],
      ['provider.receipt_cleanup', () => cleanupImageReceipts(env)],
      ['space.attachment_pins', () => reconcileAttachmentPins(env)],
    ];
    for (const [event, task] of steps) {
      try { await task(); console.log(JSON.stringify({ event: `${event}.completed` })); }
      catch (error) { console.error(JSON.stringify({ event: `${event}.failed`, error: String(error) })); }
    }
  })());
}

export default { fetch: fetchHandler, scheduled } satisfies ExportedHandler<Env>;
