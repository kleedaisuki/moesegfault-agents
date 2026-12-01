import { parseJson, stringifyJson } from './json.js';
export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string = code, public readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = 'HttpError';
  }
}

export function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set('Content-Type', 'application/json');
  return new Response(stringifyJson(value), { status, headers: h });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return json({ error: { message: error.message, type: 'agents_error', code: error.code, ...error.extra } }, error.status);
  const message = error instanceof Error ? error.message : String(error);
  const cause = /^[A-Za-z][A-Za-z0-9_.:/=-]{0,127}$/.test(message) ? message : message.match(/\bSQLITE_[A-Z_]+\b/)?.[0];
  console.error(stringifyJson({ event: 'request.failed', timestamp_ms: Date.now(), schema_version: 1, fields: { error_type: error instanceof Error ? error.name : typeof error, cause_code: cause, error_code: 'internal_error' } }));
  const databaseErrors: Record<string, [number, string, string]> = {
    budget_exceeded: [402, 'insufficient_credits', 'Insufficient credits; add credit before starting another run'],
    file_in_use: [409, 'file_in_use', 'The file is in use by an active response; wait for it to finish or cancel it before deleting'],
    file_not_ready: [409, 'file_not_ready', 'The file is not ready; wait for the upload to finish'],
    space_quota_exceeded: [409, 'space_quota_exceeded', 'Your Space storage limit has been reached'],
    space_limit_exceeded: [409, 'space_limit_exceeded', 'Your Space storage or file-count limit has been reached'],
  };
  for (const token of message.split(/[^A-Za-z0-9_]+/)) {
    const known = databaseErrors[token];
    if (known) return json({ error: { code: known[1], type: 'agents_error', message: known[2] } }, known[0]);
  }
  return json({ error: { code: 'internal_error', type: 'agents_error', message: 'The request could not be completed' } }, 500);
}

export function id(prefix: string): string { return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`; }
export function now(): number { return Date.now(); }
export function seconds(): number { return Math.floor(Date.now() / 1000); }
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export async function readJson<T = Record<string, unknown>>(req: Pick<Request, 'headers' | 'body'>, limit = 1024 * 1024): Promise<T> {
  const length = req.headers.get('Content-Length');
  if (length && Number(length) > limit) throw new HttpError(413, 'body_too_large', 'Request body exceeds the endpoint limit');
  const reader = req.body?.getReader();
  if (!reader) throw new HttpError(400, 'invalid_request_body', 'Request body is not valid JSON');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new HttpError(413, 'body_too_large', 'Request body exceeds the endpoint limit'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return parseJson(decoder.decode(bytes)) as T; }
  catch { throw new HttpError(400, 'invalid_request_body', 'Request body is not valid JSON'); }
}

export function base64url(bytes: Uint8Array): string {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) result += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(result).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function unbase64url(value: string): Uint8Array {
  const wire = value.replaceAll('-', '+').replaceAll('_', '/');
  const result = atob(wire + '='.repeat((4 - wire.length % 4) % 4));
  return Uint8Array.from(result, c => c.charCodeAt(0));
}
export async function sha256(value: string | Uint8Array): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value)));
}
export async function sha256hex(value: string | Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value))].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function randomToken(): string { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
export function constantEqual(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return difference === 0;
}
export async function seal(key: string, context: string, plaintext: string | Uint8Array): Promise<string> {
  const raw = unbase64url(key);
  if (raw.length !== 32) throw new Error('Invalid DATA_ENCRYPTION_KEY');
  const imported = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(context) }, imported, typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext));
  const envelope = new Uint8Array(13 + encrypted.length);
  envelope[0] = 1; envelope.set(nonce, 1); envelope.set(encrypted, 13);
  return base64url(envelope);
}
export async function unseal(key: string, context: string, ciphertext: string): Promise<string> {
  const raw = unbase64url(key), bytes = unbase64url(ciphertext);
  if (raw.length !== 32 || bytes.length < 29 || bytes[0] !== 1) throw new Error('Invalid encrypted envelope');
  const imported = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(1, 13), additionalData: encoder.encode(context) }, imported, bytes.slice(13)));
}
