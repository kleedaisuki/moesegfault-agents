import { stringifyJson } from './json.js';
import type { Value } from './provider.js';
import { encoder, HttpError, sha256hex } from './util.js';

const PAGE_BYTES = 256 * 1024;
// The original wasm32 cursor and limit parsers expose usize overflow errors.
const MAX_OFFSET = 0xffffffffn;

export function notModified(header: string | null, current: string): boolean {
  return header?.split(',').some(value => {
    const candidate = value.trim();
    return candidate === '*' || candidate.replace(/^W\//, '') === current;
  }) ?? false;
}

export async function journalPage(url: URL, session: string, messages: Value[], project: (message: Value) => Value): Promise<Value> {
  const prefix = `j1_${(await sha256hex(session)).slice(0, 16)}_`;
  const cursor = (offset: number) => `${prefix}${offset.toString(16)}`;
  let limit = 50, offset = messages.length, after = false, directionSeen = false, limitSeen = false;
  for (const [name, value] of url.searchParams) {
    if ((name === 'before' || name === 'after') && !directionSeen) {
      const raw = value.slice(prefix.length);
      if (!value.startsWith(prefix) || !/^[a-fA-F0-9]{1,16}$/.test(raw)) throw new HttpError(400, 'invalid_cursor', 'invalid source cursor for this session');
      const parsed = BigInt(`0x${raw}`);
      if (parsed > MAX_OFFSET) throw new HttpError(400, 'invalid_cursor', 'source cursor is out of range');
      if (parsed > BigInt(messages.length)) throw new HttpError(400, 'invalid_cursor', 'cursor is beyond the source journal');
      offset = Number(parsed); after = name === 'after'; directionSeen = true;
    } else if (name === 'limit' && !limitSeen) {
      if (!/^[0-9]+$/.test(value)) throw new HttpError(400, 'invalid_cursor', 'limit must be an integer from 1 through 100');
      const parsed = BigInt(value);
      if (parsed > MAX_OFFSET) throw new HttpError(400, 'invalid_cursor', 'invalid limit');
      limit = Number(parsed);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid_cursor', 'limit must be an integer from 1 through 100');
      limitSeen = true;
    } else throw new HttpError(400, 'invalid_cursor', 'use one before or after cursor and one optional limit');
  }
  let bytes = 0;
  const data: Value[] = [];
  for (let index = after ? offset : offset - 1; index >= 0 && index < messages.length && data.length < limit; index += after ? 1 : -1) {
    const entry = { sequence: index, message: project(messages[index]) };
    const size = encoder.encode(stringifyJson(entry)).length + 1;
    if (data.length && bytes + size > PAGE_BYTES) break;
    data.push(entry); bytes += size;
  }
  if (!after) data.reverse();
  const start = after ? offset : offset - data.length, end = after ? offset + data.length : offset;
  return { object: 'list', data, start, end, high_water: messages.length, before_cursor: cursor(start), after_cursor: cursor(end), has_older: start > 0, has_newer: end < messages.length };
}
