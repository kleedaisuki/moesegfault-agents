import { cloneJson, numberSource, parseJson, stringifyJson } from './json.js';
import { emit, TraceContext } from './telemetry.js';
import { encoder, json } from './util.js';

type Value = Record<string, any>;
type FailureKind = 'unavailable' | 'mismatch' | 'overloaded' | 'timeout' | 'cancelled';
export interface ChatRelayOptions {
  model: string;
  signal: AbortSignal;
  read: (run: string, signal?: AbortSignal) => Promise<Response>;
  sessionId?: string;
  traceparent?: string;
}
interface Receipt { run_id: string; status: string; text: string; terminal: unknown }
interface Event { type: string; data: string }
const maxReceiptBytes = 32 * 1024 * 1024;
const maxWireBytes = maxReceiptBytes + 64 * 1024;
const done = encoder.encode('data: [DONE]\n\n');
const recoveryPing = encoder.encode(':\n\n');
const keepalive = encoder.encode(': keepalive\n\n');
const object = (value: unknown): value is Value => value !== null && typeof value === 'object' && !Array.isArray(value);
class Failure extends Error {
  constructor(readonly kind: FailureKind) { super(`chat_observation_${kind}`); }
}
function overloaded(error: unknown): boolean {
  try { return object(error) && error.overloaded === true; } catch { return false; }
}
function failure(error: unknown, signal: AbortSignal, fallback: FailureKind): Failure {
  return signal.aborted ? new Failure('cancelled') : error instanceof Failure ? error : new Failure(overloaded(error) ? 'overloaded' : fallback);
}
function unsigned(value: Value, key: string): boolean {
  if (typeof value[key] !== 'number' || !Number.isInteger(value[key]) || value[key] < 0) return false;
  const source = numberSource(value, key) ?? String(value[key]);
  return /^\d+$/.test(source) && BigInt(source) <= 18446744073709551615n;
}
function terminal(value: unknown, run: string, model: string): value is Value {
  if (!object(value) || value.id !== run || value.model !== model || value.object !== 'chat.completion.chunk' || !unsigned(value, 'created') || value.error != null) return false;
  const choice = value.choices?.[0];
  return Array.isArray(value.choices) && value.choices.length === 1 && object(choice) && unsigned(choice, 'index') && choice.index === 0 && choice.finish_reason === 'stop' && object(choice.delta) && Object.keys(choice.delta).length === 0 && object(value.usage) && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key => unsigned(value.usage, key));
}
function frame(data: string): Uint8Array { return encoder.encode(data.split('\n').map(line => `data: ${line}\n`).join('') + '\n'); }
function deltaFrame(value: Value, delta: Value): Uint8Array {
  const result = cloneJson(value); delete result.usage;
  result.choices[0].delta = delta; result.choices[0].finish_reason = null;
  return frame(stringifyJson(result));
}
async function cancelBody(response: Response): Promise<void> { try { await response.body?.cancel(); } catch {} }

function deadline<T>(work: Promise<T>, milliseconds: number, signal: AbortSignal, timeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (value: T | undefined, error?: unknown): void => {
      if (settled) return; settled = true;
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (error !== undefined) reject(error); else resolve(value as T);
    };
    const abort = (): void => finish(undefined, new Failure('cancelled'));
    const timer = setTimeout(() => { timeout(); finish(undefined, new Failure('timeout')); }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(value => finish(value), error => finish(undefined, error));
  });
}
function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (cancelled: boolean): void => { clearTimeout(timer); signal.removeEventListener('abort', abort); if (cancelled) reject(new Failure('cancelled')); else resolve(); };
    const abort = (): void => finish(true);
    const timer = setTimeout(() => finish(false), milliseconds);
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
}

class Events {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  #buffer = ''; #data: string[] = []; #type = ''; #eof = false; #bytes = 0; #released = false;
  constructor(response: Response, private readonly signal: AbortSignal, private readonly limit = Infinity) {
    if (!response.body) throw new Failure('unavailable');
    this.#reader = response.body.getReader();
  }
  async next(): Promise<Event | undefined> {
    for (;;) {
      if (this.signal.aborted) throw new Failure('cancelled');
      const boundary = this.#buffer.search(/[\r\n]/);
      if (boundary >= 0 && !(this.#buffer[boundary] === '\r' && boundary + 1 === this.#buffer.length && !this.#eof)) {
        const line = this.#buffer.slice(0, boundary), width = this.#buffer[boundary] === '\r' && this.#buffer[boundary + 1] === '\n' ? 2 : 1;
        this.#buffer = this.#buffer.slice(boundary + width);
        if (line === '') {
          const event = this.#data.length ? { type: this.#type || 'message', data: this.#data.join('\n') } : undefined;
          this.#data = []; this.#type = ''; if (event) return event; continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':'), key = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1); if (value.startsWith(' ')) value = value.slice(1);
        if (key === 'data') this.#data.push(value); else if (key === 'event') this.#type = value;
        continue;
      }
      if (this.#eof) return;
      const abort = (): void => { void this.#reader.cancel().catch(() => {}); };
      this.signal.addEventListener('abort', abort, { once: true });
      try {
        const read = await this.#reader.read(); if (this.signal.aborted) throw new Failure('cancelled');
        if (!read.done) { this.#bytes += read.value.byteLength; if (this.#bytes > this.limit) throw new Failure('unavailable'); }
        try { this.#buffer += read.done ? this.#decoder.decode() : this.#decoder.decode(read.value, { stream: true }); } catch { throw new Failure('unavailable'); }
        if (read.done) this.#eof = true;
      } finally { this.signal.removeEventListener('abort', abort); }
    }
  }
  async close(): Promise<void> {
    if (this.#released) return; this.#released = true;
    try { await this.#reader.cancel(); } catch {} finally { this.#reader.releaseLock(); }
    this.#buffer = ''; this.#data = [];
  }
}

class Progress {
  bytes = 0; role = false; terminal = false;
  readonly #stream = new crypto.DigestStream('SHA-256');
  readonly #writer = this.#stream.getWriter();
  #digest?: Promise<ArrayBuffer>; #closed = false;
  constructor() { void this.#stream.digest.catch(() => {}); }
  async accept(run: string, model: string, data: string): Promise<'forward' | 'done' | 'recover'> {
    if (data === '[DONE]') return this.terminal ? 'done' : 'recover';
    if (this.terminal) throw new Failure('mismatch');
    let value: unknown; try { value = parseJson(data); } catch { throw new Failure('mismatch'); }
    if (!object(value)) throw new Failure('mismatch');
    if (object(value.error)) {
      if (Object.hasOwn(value, 'id') && value.id !== run || Object.hasOwn(value, 'model') && value.model !== model) throw new Failure('mismatch');
      this.terminal = true; return 'forward';
    }
    if (value.id !== run || value.model !== model || value.object !== 'chat.completion.chunk' || !Array.isArray(value.choices)) throw new Failure('mismatch');
    for (const choice of value.choices) {
      if (!object(choice) || !unsigned(choice, 'index') || choice.index !== 0 || !object(choice.delta)) throw new Failure('mismatch');
      const delta = choice.delta;
      if (delta.role != null) { if (delta.role !== 'assistant') throw new Failure('mismatch'); this.role = true; }
      if (delta.content != null) {
        if (typeof delta.content !== 'string') throw new Failure('mismatch');
        const bytes = encoder.encode(delta.content); this.bytes += bytes.length;
        if (!Number.isSafeInteger(this.bytes)) throw new Failure('mismatch');
        await this.#writer.write(bytes);
      }
      if (choice.finish_reason != null) { if (choice.finish_reason !== 'stop' || !terminal(value, run, model)) throw new Failure('mismatch'); this.terminal = true; }
    }
    return 'forward';
  }
  digest(): Promise<ArrayBuffer> {
    if (!this.#digest) { this.#closed = true; this.#digest = this.#writer.close().then(() => this.#stream.digest); }
    return this.#digest;
  }
  async suffix(text: string): Promise<string> {
    const bytes = encoder.encode(text);
    if (this.bytes > bytes.length || this.bytes < bytes.length && (bytes[this.bytes]! & 0xc0) === 0x80) throw new Failure('mismatch');
    const expected = new Uint8Array(await this.digest()), actual = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.subarray(0, this.bytes)));
    if (expected.some((byte, index) => byte !== actual[index])) throw new Failure('mismatch');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(this.bytes));
  }
  async close(): Promise<void> {
    if (this.#closed) return; this.#closed = true;
    try { await this.#writer.abort(); } catch {}
  }
}

export class ChatRecoveryBudget {
  reads = 0; transportMs = 0;
  remaining(): number { const remaining = 120000 - this.transportMs; if (remaining <= 0) throw new Failure('timeout'); return remaining; }
  begin(): number { if (this.reads >= 32) throw new Failure('timeout'); const remaining = this.remaining(); this.reads++; return remaining; }
  spend(elapsed: number): void { this.transportMs += elapsed; this.remaining(); }
  delay(): number { if (this.reads >= 32) throw new Failure('timeout'); return Math.min(250 * 2 ** Math.min(Math.max(0, this.reads - 1), 4), this.remaining()); }
}
function receipt(value: unknown): Receipt {
  if (!object(value) || typeof value.run_id !== 'string' || typeof value.status !== 'string' || typeof value.text !== 'string' || !Object.hasOwn(value, 'terminal')) throw new Failure('unavailable');
  return value as Receipt;
}
async function readJson(response: Response, signal: AbortSignal): Promise<Receipt> {
  if (!response.body) throw new Failure('unavailable');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
  const abort = (): void => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) { if (signal.aborted) throw new Failure('cancelled'); const { value, done } = await reader.read(); if (signal.aborted) throw new Failure('cancelled'); if (done) break; length += value.length; if (length > maxReceiptBytes) throw new Failure('unavailable'); chunks.push(value); }
    const bytes = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    try { return receipt(parseJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))); } catch (error) { throw error instanceof Failure ? error : new Failure('unavailable'); }
  } finally { signal.removeEventListener('abort', abort); try { await reader.cancel(); } catch {} reader.releaseLock(); }
}
async function subscription(response: Response, signal: AbortSignal): Promise<Receipt | undefined> {
  const events = new Events(response, signal, maxWireBytes); let reply: { status: number; body: Value } | undefined;
  try {
    for (;;) {
      let event: Event | undefined;
      try { event = await events.next(); } catch (error) { const reason = failure(error, signal, 'timeout'); if (reason.kind !== 'timeout') throw reason; return reply ? decodeReply(reply) : undefined; }
      if (!event) return reply ? decodeReply(reply) : undefined;
      if (event.data === '[DONE]') { if (!reply) throw new Failure('unavailable'); return decodeReply(reply); }
      if (event.type !== 'agents.json' || reply || encoder.encode(event.data).length > maxReceiptBytes) throw new Failure('unavailable');
      let value: unknown; try { value = parseJson(event.data); } catch { throw new Failure('unavailable'); }
      if (!object(value) || Object.keys(value).some(key => key !== 'status' && key !== 'body') || !unsigned(value, 'status') || !(value.status === 200 || value.status >= 400 && value.status < 600) || !object(value.body)) throw new Failure('unavailable');
      reply = { status: value.status, body: value.body };
    }
  } finally { await events.close(); }
}
function decodeReply(reply: { status: number; body: Value }): Receipt { if (reply.status === 429) throw new Failure('overloaded'); if (reply.status !== 200) throw new Failure('unavailable'); return receipt(reply.body); }
async function repair(progress: Progress, run: string, model: string, saved: Receipt): Promise<Uint8Array[]> {
  if (saved.run_id !== run) throw new Failure('mismatch');
  if (saved.status === 'failed' && object(saved.terminal) && object(saved.terminal.error) && typeof saved.terminal.error.code === 'string' && !Object.hasOwn(saved.terminal, 'choices')) return [frame(stringifyJson(saved.terminal)), done];
  if (saved.status !== 'completed' || !terminal(saved.terminal, run, model)) throw new Failure('mismatch');
  const suffix = await progress.suffix(saved.text), frames: Uint8Array[] = [];
  if (!progress.role) frames.push(deltaFrame(saved.terminal, { role: 'assistant' }));
  if (suffix) frames.push(deltaFrame(saved.terminal, { content: suffix }));
  frames.push(frame(stringifyJson(saved.terminal)), done); return frames;
}

class Target {
  constructor(readonly run: string, readonly options: ChatRelayOptions, readonly signal: AbortSignal) {}
  async recover(progress: Progress): Promise<Uint8Array[]> {
    const budget = new ChatRecoveryBudget(), began = Date.now(); let error: Failure | undefined;
    try { return await this.recoverUntil(progress, budget); }
    catch (cause) { error = failure(cause, this.signal, 'unavailable'); throw error; }
    finally {
      if (!this.signal.aborted) emit('observer.recovery', { session_id: this.options.sessionId, run_id: this.run, trace_id: TraceContext.parse(this.options.traceparent)?.trace_id, attempt: budget.reads, duration_ms: Date.now() - began, success: !error, outcome: error ? 'unavailable' : 'canonical_reconstructed', error_code: error?.message ?? 'none' });
    }
  }
  private async recoverUntil(progress: Progress, budget: ChatRecoveryBudget): Promise<Uint8Array[]> {
    for (;;) {
      if (this.signal.aborted) throw new Failure('cancelled');
      const remaining = budget.begin(), controller = new AbortController(), signal = AbortSignal.any([controller.signal, this.signal]);
      let response: Response | undefined, expired = false, opened = false;
      const started = Date.now();
      const request = Promise.resolve().then(() => this.options.read(this.run, signal));
      void request.then(value => { if (!opened && signal.aborted) void cancelBody(value); }, () => {});
      try {
        try {
          response = await deadline(request, remaining, this.signal, () => { expired = true; controller.abort(); }); opened = true;
        } catch (error) {
          const reason = failure(error, this.signal, 'timeout'); if (reason.kind !== 'timeout') throw reason;
        } finally { budget.spend(Math.max(Date.now() - started, expired ? remaining : 0)); }
        if (response) {
          if ([500, 502, 503, 504].includes(response.status)) await cancelBody(response);
          else if (response.status === 429) throw new Failure('overloaded');
          else if (response.status !== 200) throw new Failure('unavailable');
          else {
            const marker = response.headers.get('x-agents-internal-observer'), type = response.headers.get('Content-Type')?.toLowerCase() ?? '';
            let saved: Receipt | undefined;
            if (marker === 'chat' && type.startsWith('text/event-stream')) saved = await subscription(response, signal);
            else if (marker === null && type.startsWith('application/json')) {
              const bodyStarted = Date.now(), bodyRemaining = budget.remaining(); let bodyExpired = false;
              try { saved = await deadline(readJson(response, signal), bodyRemaining, this.signal, () => { bodyExpired = true; controller.abort(); }); }
              catch (error) { const reason = failure(error, this.signal, 'timeout'); if (reason.kind !== 'timeout') throw reason; }
              finally { budget.spend(Math.max(Date.now() - bodyStarted, bodyExpired ? bodyRemaining : 0)); }
            } else throw new Failure('unavailable');
            if (saved) return await repair(progress, this.run, this.options.model, saved);
          }
        }
      } finally { controller.abort(); if (response && !response.bodyUsed) await cancelBody(response); }
      const backoffStarted = Date.now(); await pause(budget.delay(), this.signal); budget.spend(Date.now() - backoffStarted);
    }
  }
}

class Relay {
  readonly #controller = new AbortController();
  readonly #signal: AbortSignal;
  readonly #progress = new Progress();
  readonly #target: Target;
  #source?: Events;
  #recovery?: Promise<Uint8Array[]>;
  #frames: Uint8Array[] = [];
  #finished = false;
  constructor(response: Response, private readonly options: ChatRelayOptions, readonly run: string) {
    this.#signal = AbortSignal.any([this.#controller.signal, options.signal]);
    this.#target = new Target(run, options, this.#signal);
    if (!this.#signal.aborted) this.#source = new Events(response, this.#signal);
    else void cancelBody(response);
  }
  async next(): Promise<Uint8Array | undefined> {
    try {
      for (;;) {
        if (this.#signal.aborted) return;
        const queued = this.#frames.shift(); if (queued) return queued;
        if (this.#finished) return;
        if (this.#progress.terminal) { this.#finished = true; await this.#source?.close(); this.#source = undefined; return done; }
        if (this.#source) {
          let event: Event | undefined;
          try { event = await this.#source.next(); } catch { event = undefined; }
          if (this.#signal.aborted) return;
          if (event) {
            const action = await this.#progress.accept(this.run, this.options.model, event.data);
            if (action === 'forward') return frame(event.data);
            if (action === 'done') { this.#finished = true; return done; }
          }
          await this.#source.close(); this.#source = undefined;
        }
        if (!this.#recovery) { this.#recovery = this.#target.recover(this.#progress); void this.#recovery.catch(() => {}); }
        const tick = new AbortController();
        try {
          const result = await Promise.race([this.#recovery.then(frames => ({ frames })), pause(100, AbortSignal.any([tick.signal, this.#signal])).then(() => undefined)]);
          if (!result) return recoveryPing;
          this.#frames = result.frames; this.#finished = true;
        } finally { tick.abort(); }
      }
    } catch (error) {
      const reason = failure(error, this.#signal, 'unavailable'); this.#finished = true;
      if (reason.kind === 'cancelled') { this.#frames = []; return; }
      this.#frames = [frame(stringifyJson({ error: { code: reason.message, type: 'agents_error', message: 'Original run observation unavailable; inspect this session and run before retrying.', session_id: this.options.sessionId, run_id: this.run } })), done];
      return this.#frames.shift();
    }
  }
  async close(): Promise<void> { this.#controller.abort(); await this.#source?.close(); this.#source = undefined; await this.#progress.close(); }
}

export function relayChat(response: Response, options: ChatRelayOptions): Response {
  if (response.status !== 200 || !response.headers.get('Content-Type')?.toLowerCase().startsWith('text/event-stream')) return response;
  const run = response.headers.get('X-Agents-Run'); if (run === null) return response;
  if (!/^run_[0-9a-fA-F]{32}$/.test(run)) {
    void cancelBody(response);
    return json({ error: { code: 'chat_observation_unavailable', type: 'agents_error', message: 'Run observation identity is unavailable' } }, 503);
  }
  const relay = new Relay(response, { ...options, sessionId: options.sessionId ?? response.headers.get('X-Agents-Session') ?? undefined }, run);
  let pending: Promise<Uint8Array | undefined> | undefined, closed = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      pending ??= relay.next(); const timer = new AbortController();
      try {
        const next = await Promise.race([pending.then(value => ({ value })), pause(15000, AbortSignal.any([timer.signal, options.signal])).then(() => undefined)]);
        if (!next) { controller.enqueue(keepalive); return; }
        pending = undefined;
        if (!next.value) { closed = true; await relay.close(); controller.close(); return; }
        controller.enqueue(next.value);
        if (next.value === done) { closed = true; await relay.close(); controller.close(); }
      } catch (error) { closed = true; await relay.close(); if (options.signal.aborted) controller.close(); else controller.error(error); }
      finally { timer.abort(); }
    },
    async cancel() { closed = true; await relay.close(); },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, headers: new Headers(response.headers) });
}
