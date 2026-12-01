import { parseJson, stringifyJson, copyNumberSources } from './json.js';
import type { Env, Principal } from './types.js';
import { HttpError, json, sha256, unbase64url, decoder, encoder, seconds, id, errorResponse } from './util.js';
import { responses, getSession, forwardSession } from './responses.js';
import type { Value } from './provider.js';

type Grant = { kind: 'api' | 'browser'; hash: string } | { kind: 'identity'; expires: number };
interface Create { lane: string; body: Value; generate: boolean; bytes: number }
interface Lane { active: boolean; queue: Create[] }
const MAX_QUEUE_BYTES = 4 * 1024 * 1024, MAX_EVENT_BYTES = 32 * 1024 * 1024;

async function verifiedGrant(req: Request, principal: Principal): Promise<Grant> {
  const bearer = req.headers.get('Authorization')?.replace(/^Bearer /, '');
  if (bearer && principal.via_api_key) return { kind: 'api', hash: await sha256(bearer) };
  if (bearer) {
    const claims = parseJson<{ exp: number }>(decoder.decode(unbase64url(bearer.split('.')[1]!)));
    return { kind: 'identity', expires: claims.exp };
  }
  const cookie = req.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith('__Host-magents_session='))?.slice('__Host-magents_session='.length);
  if (!cookie || !principal.csrf_token) throw new HttpError(401, 'authentication_error');
  return { kind: 'browser', hash: await sha256(cookie) };
}

class Connection {
  private lanes = new Map<string, Lane>();
  private parents = new Map<string, string>();
  private responseLanes = new Map<string, string>();
  private queuedBytes = 0;
  private queuedCount = 0;
  private active = 0;
  private controls = 0;
  private closed = false;
  private expires = Date.now() + 60 * 60 * 1000;
  private connectionId = id('ws');
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private socket: WebSocket, private env: Env, private principal: Principal, private grant: Grant, private ctx: ExecutionContext) {}
  listen(): void {
    this.socket.addEventListener('message', event => { this.receive(event.data); });
    this.socket.addEventListener('close', () => this.disconnected());
    this.socket.addEventListener('error', () => this.disconnected());
    this.timer = setTimeout(() => this.close(1000, 'Connection lifetime reached'), this.expires - Date.now());
    this.socket.accept();
  }
  private disconnected(): void {
    this.closed = true; this.parents.clear();
    if (this.timer) clearTimeout(this.timer);
    for (const lane of this.lanes.values()) lane.queue = [];
    this.queuedBytes = 0; this.queuedCount = 0;
  }
  private close(code: number, reason: string): void {
    if (!this.closed) this.socket.close(code, reason);
    this.disconnected();
  }
  private send(event: Value, lane = ''): void {
    if (this.closed) return;
    if (this.socket.bufferedAmount > MAX_EVENT_BYTES) { this.close(1009, 'Observer output buffer exceeded'); return; }
    const value = { ...event }; copyNumberSources(event, value); delete value.stream_id;
    if (lane) value.stream_id = lane;
    const wire = stringifyJson(value);
    if (encoder.encode(wire).length > MAX_EVENT_BYTES) { this.close(1009, 'Observer event exceeded'); return; }
    try { this.socket.send(wire); } catch { this.disconnected(); }
  }
  private failure(error: unknown, lane = ''): void {
    const typed = error instanceof HttpError ? error : new HttpError(500, 'internal_error', 'The response could not be observed');
    this.send({ type: 'error', status: typed.status, error: { type: typed.status === 400 ? 'invalid_request_error' : 'agents_error', code: typed.code, message: typed.message, ...typed.extra } }, lane);
  }
  private receive(data: string | ArrayBuffer): void {
    if (this.closed) return;
    let lane = '';
    try {
      if (typeof data !== 'string') throw new HttpError(400, 'invalid_message', 'Send JSON text messages');
      const bytes = encoder.encode(data).length;
      if (bytes > 1024 * 1024) throw new HttpError(400, 'request_too_large', 'WebSocket message exceeds its byte limit');
      let input: Value;
      try { input = parseJson(data); } catch { throw new HttpError(400, 'invalid_json', 'Send a JSON client event'); }
      if (!input || Array.isArray(input) || typeof input !== 'object') throw new HttpError(400, 'invalid_request_error', 'A client event must be an object');
      if (input.type === 'response.steer') { this.steer(input); return; }
      if (input.type !== 'response.create') throw new HttpError(400, 'invalid_event_type', 'Unknown Responses client event');
      if (input.stream_id != null && (typeof input.stream_id !== 'string' || !/^[A-Za-z0-9_.-]{1,256}$/.test(input.stream_id))) throw new HttpError(400, 'invalid_stream_id', 'stream_id must contain 1 to 256 ASCII letters, numbers, underscores, hyphens or periods');
      lane = input.stream_id ?? '';
      if (input.generate != null && typeof input.generate !== 'boolean') throw new HttpError(400, 'invalid_request_error', 'generate must be a boolean');
      if (input.stream != null || input.background != null) throw new HttpError(400, 'invalid_request_error', 'Do not send transport fields in a WebSocket create event');
      if (!this.lanes.has(lane)) {
        const named = [...this.lanes.keys()].filter(name => name).length;
        if (lane && named >= 32) throw new HttpError(429, 'websocket_stream_limit_reached', 'The connection has reached its named-stream limit');
        this.lanes.set(lane, { active: false, queue: [] });
      }
      if (this.queuedCount >= 64 || this.queuedBytes + bytes > MAX_QUEUE_BYTES) throw new HttpError(429, 'websocket_queue_limit_reached', 'The connection request queue is full');
      const body = { ...input, stream: true }; copyNumberSources(input, body);
      for (const key of ['type','stream_id','generate','background']) delete body[key];
      this.lanes.get(lane)!.queue.push({ lane, body, generate: input.generate ?? true, bytes });
      this.queuedBytes += bytes; this.queuedCount++;
      this.pump();
    } catch (error) { this.failure(error, lane); }
  }
  private pump(): void {
    if (this.closed) return;
    for (const lane of this.lanes.values()) {
      if (this.active >= 16) break;
      if (lane.active || !lane.queue.length) continue;
      const next = lane.queue.shift()!;
      this.queuedBytes -= next.bytes; this.queuedCount--; this.active++; lane.active = true;
      void this.dispatch(next).catch(error => this.failure(error, next.lane)).finally(() => { this.active--; lane.active = false; this.pump(); });
    }
  }
  private async authorize(): Promise<void> {
    if (Date.now() >= this.expires) throw new HttpError(401, 'authentication_error');
    const owner = this.principal.account_id;
    let valid = false;
    if (this.grant.kind === 'api') valid = !!await this.env.DB.prepare('SELECT account_id FROM api_keys WHERE key_hash=? AND account_id=? AND revoked_at IS NULL').bind(this.grant.hash, owner).first();
    if (this.grant.kind === 'identity') valid = this.grant.expires > seconds();
    if (this.grant.kind === 'browser') {
      const response = await this.env.AUTH_SESSIONS.get(this.env.AUTH_SESSIONS.idFromName(this.grant.hash)).fetch('https://auth-session.internal/session', { method: 'POST', body: stringifyJson({ token_hash: this.grant.hash, refresh_billing: false }) });
      valid = response.ok && (await response.json<Value>()).account_id === owner;
    }
    if (!valid) throw new HttpError(401, 'authentication_error', 'A valid access token or API key is required');
    for (const limiter of [this.env.ACCOUNT_RATE_LIMITER, this.env.MUTATION_RATE_LIMITER]) if (limiter && !(await limiter.limit({ key: owner })).success) throw new HttpError(429, 'request_rate_exceeded');
  }
  private async dispatch(create: Create): Promise<void> {
    await this.authorize();
    const previous = create.body.previous_response_id;
    const parentResponseId = typeof previous === 'string' && [...this.parents.values()].includes(previous) ? previous : undefined;
    const request = new Request('https://agents.internal/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stringifyJson(create.body) });
    let response: Response | undefined;
    try { response = await responses(request, this.env, this.principal, this.ctx, { connectionId: this.connectionId, connectionExpiresAt: this.expires, warmup: !create.generate, parentResponseId }); }
    catch (error) { if (previous === this.parents.get(create.lane)) this.parents.delete(create.lane); throw error; }
    if (!response) throw new HttpError(500, 'internal_error');
    if (!response.ok) {
      if (previous === this.parents.get(create.lane)) this.parents.delete(create.lane);
      const value = await response.json<Value>(); this.send({ type: 'error', status: response.status, error: value.error }, create.lane); return;
    }
    let finished = false;
    for await (const event of readEvents(response)) {
      const responseId = event.response?.id;
      if (responseId) this.responseLanes.set(responseId, create.lane);
      if (this.closed) break;
      this.send(event, create.lane);
      if (['response.completed','response.failed','response.cancelled','response.incomplete'].includes(event.type) && event.response?.incomplete_details?.reason !== 'steered') {
        finished = true;
        if (responseId && ['completed','incomplete'].includes(event.response.status)) {
          const retired = this.parents.get(create.lane);
          this.parents.set(create.lane, responseId);
          if (retired && ![...this.parents.values()].includes(retired)) this.responseLanes.delete(retired);
        } else if (responseId) this.responseLanes.delete(responseId);
      }
    }
    if (!finished && !this.closed) throw new HttpError(502, 'response_observation_lost', 'The canonical response event stream ended before its terminal event');
  }
  private steer(input: Value): void {
    const userInput = typeof input.input === 'string' ? !!input.input.trim() : Array.isArray(input.input) && input.input.length > 0 && input.input.every((item: Value) => item?.role === 'user' && (item.type == null || item.type === 'message') && (typeof item.content === 'string' || Array.isArray(item.content)));
    if (Object.keys(input).some(key => !['type','previous_response_id','input'].includes(key)) || typeof input.previous_response_id !== 'string' || !input.previous_response_id || input.previous_response_id.length > 256 || !userInput) { this.failure(new HttpError(400, 'invalid_input', 'Steering requires a target response and user input')); return; }
    if (this.controls >= 16) { this.failure(new HttpError(429, 'websocket_control_limit_reached')); return; }
    this.controls++;
    void (async () => {
      await this.authorize();
      const route = await this.env.DB.prepare('SELECT session_id FROM response_routes WHERE id=? AND account_id=?').bind(input.previous_response_id, this.principal.account_id).first<{session_id:string}>();
      if (!route) throw new HttpError(404, 'previous_response_not_found');
      const session = await getSession(this.env, this.principal.account_id, route.session_id);
      const response = await forwardSession(this.env, session, `/responses/${input.previous_response_id}/steer`, { input: input.input, execution: { connectionId: this.connectionId, connectionExpiresAt: this.expires } });
      const body = await response.json<Value>();
      if (!response.ok) { this.send({ type: 'error', status: response.status, error: body.error }, this.responseLanes.get(input.previous_response_id)); return; }
      for (const event of body.events ?? (typeof body.type === 'string' ? [body] : [])) this.send(event, this.responseLanes.get(input.previous_response_id));
    })().catch(error => this.failure(error, this.responseLanes.get(input.previous_response_id))).finally(() => { this.controls--; });
  }
}

async function* readEvents(response: Response): AsyncGenerator<Value> {
  if (!response.body) throw new HttpError(502, 'response_observation_lost');
  const reader = response.body.getReader(), text = new TextDecoder();
  let buffered = '', fields: string[] = [], bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      buffered += text.decode(chunk.value, { stream: !chunk.done });
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline).replace(/\r$/, ''); buffered = buffered.slice(newline + 1);
        if (line === '') {
          if (fields.length) { const data = fields.join('\n'); fields = []; bytes = 0; if (data !== '[DONE]') yield parseJson(data); }
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).replace(/^ /, ''); bytes += encoder.encode(data).length;
        if (bytes > MAX_EVENT_BYTES) throw new HttpError(502, 'response_event_too_large');
        fields.push(data);
      }
      if (encoder.encode(buffered).length > MAX_EVENT_BYTES) throw new HttpError(502, 'response_event_too_large');
      if (chunk.done) break;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function responseWebSocket(req: Request, env: Env, principal: Principal, ctx: ExecutionContext): Promise<Response | undefined> {
  const url = new URL(req.url);
  if (url.pathname !== '/v1/responses' || req.method !== 'GET') return undefined;
  if (url.search) throw new HttpError(400, 'invalid_request_error', 'WebSocket upgrade does not accept query parameters');
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket' || !req.headers.get('Connection')?.split(',').some(value => value.trim().toLowerCase() === 'upgrade')) return json({ error: { type: 'agents_error', code: 'upgrade_required', message: 'Use a WebSocket upgrade for GET /v1/responses' } }, 426, { Upgrade: 'websocket' });
  if (principal.csrf_token && req.headers.get('Origin') !== env.APP_ORIGIN) throw new HttpError(403, 'origin_not_allowed', 'Browser WebSockets require the application origin');
  const grant = await verifiedGrant(req, principal), pair = new WebSocketPair();
  const safePrincipal: Principal = { account_id: principal.account_id, via_api_key: principal.via_api_key, billing_refresh_failed: principal.billing_refresh_failed };
  new Connection(pair[1], env, safePrincipal, grant, ctx).listen();
  return new Response(null, { status: 101, webSocket: pair[0] });
}
