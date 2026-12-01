import { cloneJson, canonicalJson, parseJson } from './json.js';
import { readManyChunks } from './persistence.js';
import { inputMessages, providerConfig, type Value } from './provider.js';
import { createNativeItemContext } from './native-item-handles.js';
import { DYNAMIC_PREFIX } from './tools/registered-context.js';
import { decoder } from './util.js';
import type { Env } from './types.js';

export interface LegacyNativeUndispatched {
  messages: Value[];
  native_append_boundary: number;
  active_source_begin: number;
  configuration_history?: Value;
  runtime_history?: Value;
  native_item_context: Value;
  legacy_native_ready: true;
  legacy_native_agent: string;
  legacy_native_provider_binding: string;
  legacy_native_pin_hash: string;
}

function portable(messages: Value[]): Value[] | undefined {
  const items: Value[] = [];
  for (const message of messages) {
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role)
      || typeof message.content !== 'string' || message.tool_calls?.length || message.tool_call_id) return;
    if (message.content) items.push({ type: 'message', role: message.role,
      content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content }] });
  }
  return items;
}

function indices(history: Value): number[] | undefined {
  const end = history.end, begin = history.window?.begin ?? 0, protectedItems: number[] = history.window?.protected ?? [];
  if (!Number.isSafeInteger(end) || !Number.isSafeInteger(begin) || begin < 0 || begin > end || !Array.isArray(protectedItems)
    || protectedItems.some((index, ordinal) => !Number.isSafeInteger(index) || index < 0 || index >= begin
      || ordinal > 0 && protectedItems[ordinal - 1] >= index)) return;
  return [...protectedItems, ...Array.from({ length: end - begin }, (_, index) => begin + index)];
}

function rebase(history: Value, selected: number[], end: number): Value | undefined {
  if (!history) return;
  if (!Array.isArray(history.updates) || history.updates.some((index: number, ordinal: number) => !Number.isSafeInteger(index)
    || index < 0 || index >= end || ordinal > 0 && history.updates[ordinal - 1] >= index)
    || Object.values(history.active ?? {}).some(index => !history.updates.includes(index))) return;
  const mapped = new Map(selected.map((index, ordinal) => [index, ordinal + 1]));
  return { ...cloneJson(history), updates: history.updates.filter((index: number) => mapped.has(index)).map((index: number) => mapped.get(index)),
    active: Object.fromEntries(Object.entries(history.active ?? {}).filter(([, index]) => mapped.has(index as number))
      .map(([name, index]) => [name, mapped.get(index as number)])) };
}

export async function projectLegacyNativeUndispatched(env: Env, storage: DurableObjectStorage, data: Value): Promise<LegacyNativeUndispatched | undefined> {
  const record = data.record, run = data.run, batch = run.native_input, stored = data.native_context;
  if (record.context_layout !== 'dynamic_v2' || data.messages[0]?.content !== DYNAMIC_PREFIX) return;
  const pending: Value[] = data.pending_configurations ?? [], configuration = record.configuration;
  if (!Array.isArray(pending) || pending.length > 1 || pending.length && canonicalJson(pending[0]) !== canonicalJson(configuration)) return;
  const target = await providerConfig(env, record.owner_id, record.pinned.model);
  if (target.protocol !== 'responses') return;
  const authority = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, target);
  let items: Value[] = [], configurationHistory: Value, runtimeHistory: Value;
  let messageEnd = batch?.message_begin ?? data.messages.length;
  if (!Number.isSafeInteger(messageEnd) || messageEnd < 1 || messageEnd > data.messages.length) return;
  if (stored) {
    const history = stored.history, selected: number[] | undefined = history ? indices(history) : undefined;
    if (!selected || history.source_session_id !== record.id || history.provider_binding !== authority.provider_binding
      || typeof history.generation !== 'string' || !/^[a-f0-9]{64}$/.test(history.generation)
      || !Number.isSafeInteger(stored.messages_end) || stored.messages_end < 1 || stored.messages_end > data.messages.length) return;
    const meta = await storage.get<Value>(`native:${history.generation}:meta`);
    if (!meta || meta.binding !== authority.provider_binding || !Number.isSafeInteger(meta.end) || meta.end < history.end) return;
    const bytes = await readManyChunks(storage, selected.map(index => `native:${history.generation}:entry:${index}`));
    if (bytes.some(value => value === undefined)) return;
    items = bytes.map(value => parseJson<Value>(decoder.decode(value!)));
    configurationHistory = rebase(history.configuration, selected, history.end);
    runtimeHistory = rebase(history.context, selected, history.end);
    if (history.configuration && !configurationHistory || history.context && !runtimeHistory) return;
    messageEnd = stored.messages_end;
  } else {
    const historyBegin = batch?.history_begin ?? 0, instructions: Value[] = data.history_instructions ?? [];
    if (!Number.isSafeInteger(historyBegin) || historyBegin < 0 || historyBegin > instructions.length) return;
    const initial = portable([...instructions.slice(0, historyBegin), ...data.messages.slice(1, messageEnd)]);
    if (!initial) return;
    items = initial;
  }
  let active = items.length;
  if (batch) {
    if (!Array.isArray(batch.items) || !Number.isSafeInteger(batch.message_begin) || !Number.isSafeInteger(batch.message_end)
      || messageEnd > batch.message_begin || batch.message_begin < 1 || batch.message_end < batch.message_begin || batch.message_end > data.messages.length
      || batch.items.some((item: Value) => item.type !== 'message' || !['system', 'developer', 'user'].includes(item.role))) return;
    const before = portable(data.messages.slice(messageEnd, batch.message_begin));
    if (!before) return;
    items.push(...before);
    active = items.length;
    items.push(...cloneJson(batch.items));
    messageEnd = batch.message_end;
  }
  const tail = portable(data.messages.slice(messageEnd));
  if (!tail) return;
  items.push(...tail);
  if (!configurationHistory && !pending.length) return;
  const prefix = { type: 'message', role: 'system', content: [{ type: 'input_text', text: DYNAMIC_PREFIX }] };
  return { messages: inputMessages([prefix, ...items]), native_append_boundary: items.length + 1,
    active_source_begin: active + 1, configuration_history: configurationHistory, runtime_history: runtimeHistory,
    native_item_context: authority, legacy_native_ready: true, legacy_native_agent: record.agent_id,
    legacy_native_provider_binding: authority.provider_binding, legacy_native_pin_hash: authority.pin_hash };
}
