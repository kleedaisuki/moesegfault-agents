import { parseJson,stringifyJson,canonicalJson,copyNumberSources } from '../json.js';
import { readJson,HttpError } from '../util.js';
export type Json = Record<string, any>;
export function json(value: unknown, status = 200): Response {
  return new Response(stringifyJson(value),{status,headers:{'Content-Type':'application/json'}});
}
export function fail(status: number, code: string, message: string): Response {
  return json({ error: { code, type: 'agents_error', message } }, status);
}
export function uid(prefix: string): string { return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`; }
export async function hash(value: string | ArrayBuffer | Uint8Array): Promise<string> {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource)), x => x.toString(16).padStart(2, '0')).join('');
}
export function list(data: Json[], more = false): Response {
  return json({ object: 'list', data, has_more: more, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
}
export function limit(url: URL, fallback = 20): number {
  const n = Number(url.searchParams.get('limit') ?? fallback);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 0;
}
export async function body(req: Request): Promise<Json | undefined> {
  try { const value: unknown = await readJson(req,16*1024*1024); return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined; } catch(error) { if(error instanceof HttpError&&error.status===413)throw error;return undefined; }
}

export const stableStringify=canonicalJson;

export function floatProperty<T extends Json>(value:T,key:keyof T&string):T{
  const number=value[key];if(typeof number!=='number'||!Number.isFinite(number))return value;
  const text=String(number),wire=/[.eE]/.test(text)?text:`${text}.0`;
  copyNumberSources(parseJson<Record<string,number>>(`{${JSON.stringify(key)}:${wire}}`),value);return value;
}
