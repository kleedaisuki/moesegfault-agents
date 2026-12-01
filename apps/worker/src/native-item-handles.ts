import { canonicalJson, cloneJson, parseJson, stringifyJson } from './json.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import type { Env } from './types.js';
import type { Value } from './provider.js';
import type { SessionRecord } from './responses.js';
import { HttpError, encoder, seal, sha256hex, unseal, base64url, unbase64url } from './util.js';

const PREFIX = 'mnri1.';
const MAX_HANDLE_BYTES = 8192;
type NativeStorage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;

export interface NativeItemContext {
  owner: string;
  agent: string;
  pin_hash: string;
  provider_binding: string;
}
export interface ItemReference {
  version: 1;
  source_session_id: string;
  response_id: string;
  public_id: string;
  generation: string;
  index: number;
  agent: string;
  pin_hash: string;
  provider_binding: string;
  digest: string;
}
export interface NativeHistoryReference {
  source_session_id: string;
  generation: string;
  end: number;
  provider_binding: string;
}
export interface LocalNativeItems {
  record: SessionRecord;
  storage: NativeStorage;
  readResponse(id: string): Promise<Value | undefined>;
}
const clientFamilies = new Set(['computer_call', 'local_shell_call', 'shell_call', 'apply_patch_call', 'computer_call_output', 'local_shell_call_output', 'shell_call_output', 'apply_patch_call_output']);
const referenceFields = ['version', 'source_session_id', 'response_id', 'public_id', 'generation', 'index', 'agent', 'pin_hash', 'provider_binding', 'digest'];
const name = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const hex = (value: unknown): value is string => typeof value === 'string' && /^[A-Fa-f0-9]{64}$/.test(value);
function invalid(): never { throw new HttpError(400, 'invalid_native_item_handle'); }
function missing(): never { throw new HttpError(404, 'native_item_not_found'); }
function mismatch(): never { throw new HttpError(400, 'native_item_context_mismatch'); }
export function invalidNativeItemLookup(error: unknown): boolean {
  return error instanceof HttpError && ['invalid_native_item_handle', 'native_item_context_mismatch', 'native_item_not_found', 'response_not_retained'].includes(error.code);
}

export function validateNativeItemReference(value: unknown): asserts value is ItemReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const item = value as ItemReference;
  if (Object.keys(item).some(key => !referenceFields.includes(key)) || item.version !== 1
      || ![item.source_session_id, item.response_id, item.public_id, item.agent].every(name)
      || ![item.generation, item.pin_hash, item.provider_binding, item.digest].every(hex)
      || !Number.isSafeInteger(item.index) || item.index < 0) return invalid();
}

export async function createNativeItemContext(owner: string, agent: string, pinned: Value, config: { protocol: string; base_url: string; model?: string }): Promise<NativeItemContext> {
  const binding = { owner, provider: pinned.model.provider, protocol: config.protocol, base_url: config.base_url, model: config.model ?? pinned.model.model, credential_id: pinned.model.credential_id ?? null };
  return { owner, agent, pin_hash: await sha256hex(canonicalJson(pinned)), provider_binding: await sha256hex(canonicalJson(binding)) };
}
// Legacy serde_json maps sort keys while preserving arbitrary-precision number spellings.
export function nativeItemDigest(item: Value): Promise<string> { return sha256hex(canonicalJson(item)); }
export function nativeOriginDigest(item: Value): Promise<string> {
  const part = item.type === 'function_call_output' && Array.isArray(item.output) && item.output.length === 1 ? item.output[0] : undefined;
  const normalized = part?.type === 'input_text' && typeof part.text === 'string' && Object.keys(part).length === 2 ? cloneJson(item) : item;
  if (normalized !== item) normalized.output = part.text;
  return nativeItemDigest(normalized);
}


export async function newNativeItemReference(record: SessionRecord, history: NativeHistoryReference, responseId: string, round: number, ordinal: number, physicalOrdinal: number, itemCount: number, item: Value): Promise<ItemReference> {
  const first = history.end - itemCount;
  if (![round, ordinal, physicalOrdinal, itemCount, first].every(value => Number.isSafeInteger(value) && value >= 0) || physicalOrdinal >= itemCount) return invalid();
  const reference: ItemReference = { version: 1, source_session_id: record.id, response_id: responseId, public_id: `item_${responseId}_${round}_${ordinal}`, generation: history.generation, index: first + physicalOrdinal, agent: record.agent_id, pin_hash: await sha256hex(canonicalJson(record.pinned)), provider_binding: history.provider_binding, digest: await nativeItemDigest(item) };
  validateNativeItemReference(reference);
  return reference;
}

export async function sealNativeItem(reference: ItemReference, key: string, owner: string): Promise<string> {
  validateNativeItemReference(reference);
  try { return PREFIX + await seal(key, `responses:native-item:v1:${owner}:${reference.public_id}`, stringifyJson(reference)); }
  catch { return invalid(); }
}
export async function openNativeItem(key: string, context: NativeItemContext, publicId: string, token: string): Promise<ItemReference> {
  if (!name(publicId) || typeof token !== 'string' || encoder.encode(token).length > MAX_HANDLE_BYTES || !token.startsWith(PREFIX)) return invalid();
  const ciphertext = token.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(ciphertext)) return invalid();
  try { if (base64url(unbase64url(ciphertext)) !== ciphertext) return invalid(); } catch { return invalid(); }
  let reference: ItemReference;
  try { reference = parseJson<ItemReference>(await unseal(key, `responses:native-item:v1:${context.owner}:${publicId}`, token.slice(PREFIX.length))); }
  catch { return invalid(); }
  validateNativeItemReference(reference);
  if (reference.public_id !== publicId || reference.agent !== context.agent || reference.pin_hash !== context.pin_hash || reference.provider_binding !== context.provider_binding) return mismatch();
  return reference;
}

export function nativeResponseId(publicId: string): string {
  if (!name(publicId)) return invalid();
  const input = /^(resp_.*)_input_([0-9]+)$/.exec(publicId);
  if (input && BigInt(input[2]) <= 18446744073709551615n) return input[1];
  const ordinary = /^(?:msg_|fc_)(resp_.*)_([0-9]+)$/.exec(publicId);
  if (ordinary && BigInt(ordinary[2]) <= 18446744073709551615n) return ordinary[1];
  const native = /^item_(resp_.*)_([0-9]+)_([0-9]+)$/.exec(publicId);
  if (native && BigInt(native[2]) <= 18446744073709551615n && BigInt(native[3]) <= 18446744073709551615n) return native[1];
  return invalid();
}

export async function registerNativeItem(storage: NativeStorage, reference: ItemReference): Promise<void> {
  validateNativeItemReference(reference);
  const key = `native:public:${reference.public_id}`;
  const prior = await storage.get<ItemReference>(key);
  if (prior) {
    if (canonicalJson(prior) !== canonicalJson(reference)) throw new HttpError(409, 'native_item_identity_conflict');
    return;
  }
  await storage.put(key, reference);
}
export async function nativeItemHandle(storage: NativeStorage, publicId: string): Promise<ItemReference> {
  if (!name(publicId)) return invalid();
  const reference = await storage.get<ItemReference>(`native:public:${publicId}`);
  if (!reference) return missing();
  validateNativeItemReference(reference);
  return reference;
}
export async function nativeItemToken(storage: NativeStorage, key: string, owner: string, publicId: string): Promise<string> {
  const slot = `native:sealed:${publicId}`;
  const prior = await storage.get<string>(slot);
  if (prior !== undefined) return prior;
  const token = await sealNativeItem(await nativeItemHandle(storage, publicId), key, owner);
  // Reuse the first durable random-nonce ciphertext so public replay bytes remain stable.
  await storage.put(slot, token);
  return token;
}

export async function readNativeItem(storage: NativeStorage, record: SessionRecord, reference: ItemReference): Promise<Value> {
  validateNativeItemReference(reference);
  if (record.id !== reference.source_session_id || record.agent_id !== reference.agent || await sha256hex(canonicalJson(record.pinned)) !== reference.pin_hash) return invalid();
  const actual = await nativeItemHandle(storage, reference.public_id);
  if (canonicalJson(actual) !== canonicalJson(reference)) return invalid();
  const item = await readChunkJson<Value>(storage, `native:${reference.generation}:entry:${reference.index}`);
  if (item === undefined) return missing();
  if (await nativeItemDigest(item) !== reference.digest) throw new HttpError(500, 'native_item_integrity_error');
  return item;
}

function retainedResponse(response: Value): Value {
  if (!response || response.deleted || response.request?.store === false) throw new HttpError(404, 'response_not_retained');
  return response;
}
export async function lookupNativeItem(storage: NativeStorage, record: SessionRecord, publicId: string, reference: ItemReference | undefined, binding: string, readResponse: (id: string) => Promise<Value | undefined>): Promise<Value> {
  if (!reference) {
    const response = retainedResponse(await readResponse(nativeResponseId(publicId)));
    reference = await storage.get<ItemReference>(`native:public:${publicId}`);
    if (!reference) {
      const output = Array.isArray(response.output) ? response.output : response.output?.items ?? [];
      const found = [...(response.input_items ?? []), ...output].find((item: Value) => item.id === publicId);
      if (!found) return missing();
      if (['reasoning', 'compaction', 'item_reference'].includes(found.type)) return invalid();
      const item = cloneJson(found);
      if (!clientFamilies.has(item.type)) delete item.id;
      return item;
    }
  }
  if (reference.public_id !== publicId || reference.provider_binding !== binding) return mismatch();
  return readNativeItem(storage, record, reference);
}

async function lengthKey(parts: string[]): Promise<string> {
  const values = parts.map(part => encoder.encode(part));
  const bytes = new Uint8Array(values.reduce((size, value) => size + 8 + value.length, 0));
  let offset = 0;
  for (const value of values) { new DataView(bytes.buffer).setBigUint64(offset, BigInt(value.length)); offset += 8; bytes.set(value, offset); offset += value.length; }
  return sha256hex(bytes);
}

export function effectiveNativeOutputIndices(output: Value[], dynamic: boolean, status: string): number[] {
  return output.flatMap((item, index) => !dynamic || item.type !== 'function_call' || item.name !== '__agents_call_tool' || (status === 'completed' && (item.status === undefined || item.status === 'completed')) ? [index] : []);
}

export function nativeOutputGeneration(sessionId: string, responseId: string, round: number): Promise<string> {
  return lengthKey([sessionId, `response:${responseId}:round:${round}`, 'generation']);
}
export async function persistNativeOutput(storage: NativeStorage, record: SessionRecord, context: NativeItemContext, responseId: string, round: number, items: Value[], publicIds?: (string | undefined)[]): Promise<ItemReference[]> {
  const operation = `response:${responseId}:round:${round}`;
  const generation = await nativeOutputGeneration(record.id, responseId, round);
  // Streaming grows a completed prefix; immutable prefixes share the round's private slots.
  const operationKey = `native:operation:${await lengthKey([record.id, `${operation}:prefix:${items.length}`])}`;
  const digest = await lengthKey(['replace', context.provider_binding, canonicalJson(items)]);
  const receipt = await storage.get<{ digest: string; history: NativeHistoryReference }>(operationKey);
  if (receipt && (receipt.digest !== digest || receipt.history.provider_binding !== context.provider_binding)) throw new HttpError(409, 'native_context_operation_conflict');
  const history: NativeHistoryReference = { source_session_id: record.id, generation, end: items.length, provider_binding: context.provider_binding };
  const meta = await storage.get<{ binding: string; end: number }>(`native:${generation}:meta`);
  if (meta && meta.binding !== context.provider_binding) throw new HttpError(409, 'native_context_provider_mismatch');
  const refs: ItemReference[] = [];
  for (const [index, item] of items.entries()) {
    const reference = await newNativeItemReference(record, history, responseId, round, index, index, items.length, item);
    if (publicIds?.[index] !== undefined) reference.public_id = publicIds[index]!;
    validateNativeItemReference(reference);
    const entry = `native:${generation}:entry:${index}`;
    const existing = await storage.get<unknown>(`native:public:${reference.public_id}`);
    if (!existing && meta && index < meta.end) {
      const stored = await readChunkJson<Value>(storage, entry);
      if (stored === undefined || await nativeItemDigest(stored) !== reference.digest) throw new HttpError(409, 'native_context_append_conflict');
    }
    if (!existing) await writeChunkJson(storage, entry, item);
    await registerNativeItem(storage, reference);
    await storage.put(`native:origin:${generation}:${await nativeOriginDigest(item)}`, index);
    refs.push(reference);
  }
  await storage.put(operationKey, { digest, history });
  await storage.put(`native:${generation}:meta`, { binding: context.provider_binding, end: Math.max(items.length, meta?.end ?? 0) });
  return refs;
}

async function sourceRecord(env: Env, owner: string, sessionId: string): Promise<SessionRecord> {
  const row = await env.DB.prepare('SELECT config_snapshot_json FROM sessions WHERE account_id=? AND id=?').bind(owner, sessionId).first<{ config_snapshot_json: string }>();
  return row ? parseJson<SessionRecord>(row.config_snapshot_json) : missing();
}
async function resolveOne(env: Env, context: NativeItemContext, publicId: string, token: string | undefined, local?: LocalNativeItems): Promise<Value> {
  const reference = token === undefined ? undefined : await openNativeItem(env.DATA_ENCRYPTION_KEY, context, publicId, token);
  let sourceId = reference?.source_session_id;
  if (!sourceId) {
    const route = await env.DB.prepare('SELECT session_id FROM response_routes WHERE account_id=? AND id=?').bind(context.owner, nativeResponseId(publicId)).first<{ session_id: string }>();
    if (!route) return missing();
    sourceId = route.session_id;
  }
  const source = local?.record.id === sourceId ? local.record : await sourceRecord(env, context.owner, sourceId);
  if (source.owner_id !== context.owner || source.agent_id !== context.agent || await sha256hex(canonicalJson(source.pinned)) !== context.pin_hash) return mismatch();
  if (local && local.record.id === source.id) return lookupNativeItem(local.storage, local.record, publicId, reference, context.provider_binding, local.readResponse);
  const namespace = source.runtime_profile === 'standard4g' ? env.SESSION_4G : env.SESSIONS;
  const result = await namespace.get(namespace.idFromName(`${context.owner}:${source.id}`)).fetch('https://session/native-item', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stringifyJson({ id: publicId, binding: context.provider_binding, reference: reference ?? null }) });
  if ([400, 403, 404].includes(result.status)) return missing();
  if (!result.ok) throw new HttpError(503, 'native_item_lookup_unavailable');
  return parseJson<Value>(await result.text());
}

export async function resolveNativeInput(env: Env, context: NativeItemContext, items: Value[], local?: LocalNativeItems): Promise<Value[]> {
  const result: Value[] = [];
  for (const item of items) {
    if (!['item_reference', 'reasoning'].includes(item?.type)) { result.push(item); continue; }
    if (typeof item.id !== 'string' || (item.encrypted_content !== undefined && typeof item.encrypted_content !== 'string')) return invalid();
    const raw = await resolveOne(env, context, item.id, item.encrypted_content, local);
    if (item.type === 'reasoning' && raw.type !== 'reasoning') return invalid();
    result.push(raw);
  }
  return result;
}

export async function lookupNativeItemRequest(storage: NativeStorage, record: SessionRecord, input: Value, readResponse: (id: string) => Promise<Value | undefined>): Promise<Value> {
  const allowed = ['id', 'binding', 'reference', 'trusted_origin', 'expected_response'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key)) || typeof input.id !== 'string' || typeof input.binding !== 'string' || (input.trusted_origin !== undefined && typeof input.trusted_origin !== 'boolean')) return invalid();
  try {
    if (input.trusted_origin) {
      const reference = await nativeItemHandle(storage, input.id);
      if (reference.response_id !== input.expected_response || reference.provider_binding !== input.binding) return invalid();
      return readNativeItem(storage, record, reference);
    }
    return await lookupNativeItem(storage, record, input.id, input.reference ?? undefined, input.binding, readResponse);
  } catch (error) {
    if (invalidNativeItemLookup(error)) return missing();
    throw error;
  }
}

export interface NativeItemOrigin {
  source_session_id?: string | null;
  response_id?: string | null;
  provider_binding?: string | null;
}
export async function resolveNativeOrigin(env: Env, context: NativeItemContext, publicId: string, origin: NativeItemOrigin, local?: LocalNativeItems): Promise<Value | undefined> {
  if (!origin.source_session_id || !origin.response_id) return invalid();
  if (origin.provider_binding !== context.provider_binding) return undefined;
  const source = local?.record.id === origin.source_session_id ? local.record : await sourceRecord(env, context.owner, origin.source_session_id);
  if (source.owner_id !== context.owner || source.agent_id !== context.agent || await sha256hex(canonicalJson(source.pinned)) !== context.pin_hash) return undefined;
  if (local && local.record.id === source.id) {
    const reference = await nativeItemHandle(local.storage, publicId);
    if (reference.response_id !== origin.response_id || reference.provider_binding !== context.provider_binding) return invalid();
    return readNativeItem(local.storage, local.record, reference);
  }
  const namespace = source.runtime_profile === 'standard4g' ? env.SESSION_4G : env.SESSIONS;
  const result = await namespace.get(namespace.idFromName(`${context.owner}:${source.id}`)).fetch('https://session/native-item', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stringifyJson({ id: publicId, binding: context.provider_binding, reference: null, trusted_origin: true, expected_response: origin.response_id }) });
  if ([400, 403, 404].includes(result.status)) return missing();
  if (!result.ok) throw new HttpError(503, 'native_item_lookup_unavailable');
  return parseJson<Value>(await result.text());
}

export async function authorizedNativeOrigins(storage: NativeStorage, history: NativeHistoryReference & { window?: { begin: number; protected?: number[] } }, candidates: Iterable<string>): Promise<Set<string>> {
  const result = new Set<string>(), hashes = [...candidates];
  const window = history.window, protectedItems = window?.protected ?? [];
  const validWindow = !window || Number.isSafeInteger(window.begin) && window.begin >= 0 && window.begin <= history.end && protectedItems.every((index, position) => Number.isSafeInteger(index) && index >= 0 && index < window.begin && (position === 0 || protectedItems[position - 1] < index));
  for (let start = 0; start < hashes.length; start += 128) {
    const batch = hashes.slice(start, start + 128), keys = batch.map(hash => `native:origin:${history.generation}:${hash}`);
    const values = await storage.get<unknown>(keys);
    for (const [position, key] of keys.entries()) {
      const index = values.get(key);
      if (index === undefined) continue;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new HttpError(500, 'native_origin_corrupt');
      if (index < history.end && validWindow && (!window || index >= window.begin || protectedItems.includes(index))) result.add(batch[position]);
    }
  }
  return result;
}

export async function resolveNativeInputWithOrigins(env: Env, context: NativeItemContext, items: Value[], local?: LocalNativeItems): Promise<{ items: Value[]; provenance: Record<string, NativeItemOrigin> }> {
  const resolved = await resolveNativeInput(env, context, items, local), provenance: Record<string, NativeItemOrigin> = {};
  for (const item of items) {
    if (!['reasoning', 'item_reference'].includes(item.type)) continue;
    if (typeof item.encrypted_content === 'string') {
      const reference = await openNativeItem(env.DATA_ENCRYPTION_KEY, context, item.id, item.encrypted_content);
      provenance[item.id] = { source_session_id: reference.source_session_id, response_id: reference.response_id, provider_binding: reference.provider_binding };
    } else {
      const response = nativeResponseId(item.id);
      const route = await env.DB.prepare('SELECT session_id FROM response_routes WHERE account_id=? AND id=?').bind(context.owner, response).first<{ session_id: string }>();
      if (!route) return missing();
      provenance[item.id] = { source_session_id: route.session_id, response_id: response, provider_binding: context.provider_binding };
    }
  }
  return { items: resolved, provenance };
}

function summaryProjection(item: Value): Value | undefined {
  const text = (Array.isArray(item.summary) ? item.summary : []).flatMap((part: Value) => typeof part?.text === 'string' ? [part.text] : []).join('\n');
  return text ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] } : undefined;
}

export async function resolveNativeConversation(env: Env, context: NativeItemContext, items: Value[], provenance: Record<string, NativeItemOrigin>, local?: LocalNativeItems, expandCompaction?: (items: Value[]) => Promise<Value[]>): Promise<Value[]> {
  const result: Value[] = [];
  for (const item of items) {
    const origin = typeof item.id === 'string' ? provenance[item.id] : undefined;
    if (item.type === 'reasoning') {
      if (!origin) { result.push(...await resolveNativeInput(env, context, [item], local)); continue; }
      const raw = await resolveNativeOrigin(env, context, item.id, origin, local);
      const restored = raw ?? summaryProjection(item);
      if (restored) result.push(restored);
      continue;
    }
    if (item.type === 'item_reference') { result.push(...await resolveNativeInput(env, context, [item], local)); continue; }
    if (item.type === 'compaction') {
      if (!expandCompaction) throw new HttpError(400, 'native_context_resolution_required');
      result.push(...await expandCompaction([item]));
      continue;
    }
    if (origin?.provider_binding && origin.provider_binding !== context.provider_binding && !['message', 'function_call', 'function_call_output', 'reasoning', 'compaction'].includes(item.type)) throw new HttpError(400, 'unsupported_native_context_transfer');
    const projected = cloneJson(item);
    if (!clientFamilies.has(projected.type)) delete projected.id;
    delete projected.created_by;
    result.push(projected);
  }
  return result;
}
