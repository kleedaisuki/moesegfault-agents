import { pinnedHash } from './auxiliary.js';
import { cloneJson, parseJson, stringifyJson } from './json.js';
import { createNativeItemContext, type NativeItemContext } from './native-item-handles.js';
import { readManyChunks } from './persistence.js';
import { inputMessages, providerConfig, type Value } from './provider.js';
import type { Env } from './types.js';
import { decoder, encoder, HttpError, seal } from './util.js';

interface Revision {
  updates: number[];
  active?: Record<string, number>;
}

export interface LegacyNativeCompactionProjection {
  messages: Value[];
  activeBoundary: number;
  native_item_context: NativeItemContext;
  native_append_boundary: number;
  configuration_history: Revision;
  runtime_history: Revision;
  legacy_native_ready: true;
  legacy_native_agent: string;
  legacy_native_provider_binding: string;
  legacy_native_pin_hash: string;
  compactionItem?: { type: 'compaction'; id: string; encrypted_content: string };
}

function livePositions(revision: Revision | undefined, end: number): number[] | undefined {
  if (!revision || !Array.isArray(revision.updates) || revision.updates.length === 0) return;
  const updates = new Set(revision.updates);
  if (revision.updates.some((position, index) => !Number.isSafeInteger(position) || position < 0 || position >= end
    || (index > 0 && revision.updates[index - 1]! >= position))) return;
  const active = Object.values(revision.active ?? {});
  if (active.some(position => !updates.has(position))) return;
  return active.length ? [...new Set(active)].sort((a, b) => a - b) : [revision.updates.at(-1)!];
}

function rebase(revision: Revision, positions: number[], start: number): Revision {
  const offsets = new Map(positions.map((position, index) => [position, start + index]));
  return { ...cloneJson(revision), updates: positions.map(position => offsets.get(position)!),
    active: Object.fromEntries(Object.entries(revision.active ?? {}).filter(([, position]) => offsets.has(position))
      .map(([name, position]) => [name, offsets.get(position)!])) };
}

function textMessage(role: string, content: string): Value {
  return { type: 'message', role, content: [{ type: 'input_text', text: content }] };
}

// Rust replaces the working window, not the immutable journal. Active provider
// frames are copied in configuration-then-runtime order and get new positions.
export async function projectLegacyNativeCompaction(env: Env, storage: DurableObjectStorage, data: Value, summary: string): Promise<LegacyNativeCompactionProjection | undefined> {
  const record = data.record, run = data.run, response = run.response;
  const history = data.native_context?.history, tail = run.compaction_tail?.native;
  if (!history || history.source_session_id !== record.id || !/^[a-f0-9]{64}$/.test(history.generation)
    || !Number.isSafeInteger(history.end) || history.end < 0 || !Array.isArray(tail) || tail.length > 1
    || tail.some(item => item.role !== 'user' || item.type !== 'message')) return;
  const configurationPositions = livePositions(history.configuration, history.end);
  const runtimePositions = livePositions(history.context, history.end);
  if (!configurationPositions || !runtimePositions || typeof data.messages[0].content !== 'string') return;
  const protectedMessages: Value[] = data.history_instructions ?? [];
  if (!Array.isArray(protectedMessages) || protectedMessages.some(message => !['system', 'developer'].includes(message.role)
    || typeof message.content !== 'string' || (message.tool_calls?.length ?? 0) > 0)) return;
  let context;
  try {
    const target = await providerConfig(env, record.owner_id, record.pinned.model);
    if (target.protocol !== 'responses') return;
    context = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, target);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return;
    throw error;
  }
  if (context.provider_binding !== history.provider_binding) return;
  const meta = await storage.get<{ binding: string; end: number }>(`native:${history.generation}:meta`);
  if (!meta || meta.binding !== context.provider_binding || !Number.isSafeInteger(meta.end) || meta.end < history.end) return;
  const positions = [...configurationPositions, ...runtimePositions];
  const stored = await readManyChunks(storage, positions.map(position => `native:${history.generation}:entry:${position}`));
  if (stored.some(bytes => bytes === undefined)) return;
  const frames = stored.map(bytes => parseJson<Value>(decoder.decode(bytes!)));
  const prefix = textMessage('system', data.messages[0].content);
  const core = [prefix, ...protectedMessages.map(message => textMessage(message.role, message.content)), textMessage('user', summary), ...tail];
  const input = [...core, ...frames];
  const configuration = rebase(history.configuration, configurationPositions, core.length);
  const runtime = rebase(history.context, runtimePositions, core.length + configurationPositions.length);
  let compactionItem: LegacyNativeCompactionProjection['compactionItem'];
  if (response.request.context_management?.length) {
    if (run.id !== response.id) return;
    const id = `item_${run.id}_${18446744073709551615n - BigInt(data.compact_count ?? 0)}_0`;
    const opaque = { version: 1, model: record.agent_id, prefix_hash: await pinnedHash(record.pinned),
      instructions: response.effective_instructions ?? response.request.instructions ?? null,
      messages: [data.messages[0], ...protectedMessages, { role: 'user', content: summary }, ...run.compaction_tail.messages],
      ...(record.configuration ? { configuration: record.configuration } : {}), native: core };
    const plaintext = stringifyJson(opaque);
    if (encoder.encode(plaintext).length > 2 * 1024 * 1024) return;
    compactionItem = { type: 'compaction', id,
      encrypted_content: `mcmp1.${await seal(env.DATA_ENCRYPTION_KEY, `responses:compaction:${record.owner_id}:${id}`, plaintext)}` };
  }
  return { messages: inputMessages(input), activeBoundary: core.length - tail.length,
    native_item_context: context, native_append_boundary: input.length,
    configuration_history: configuration, runtime_history: runtime, legacy_native_ready: true,
    legacy_native_agent: record.agent_id, legacy_native_provider_binding: context.provider_binding,
    legacy_native_pin_hash: context.pin_hash, compactionItem };
}
