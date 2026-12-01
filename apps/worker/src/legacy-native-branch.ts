import { cloneJson, parseJson } from './json.js';
import { readManyChunks } from './persistence.js';
import { createNativeItemContext } from './native-item-handles.js';
import { inputMessages, providerConfig, type Value } from './provider.js';
import { DYNAMIC_PREFIX } from './tools/registered-context.js';
import { HttpError } from './util.js';
import type { Env } from './types.js';

type HistoryStore = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function unavailable(): never { throw new HttpError(409, 'legacy_branch_native_projection_pending'); }
function populated(value: Value): boolean { return Array.isArray(value) ? value.length > 0 : value != null && value !== false && (typeof value !== 'object' || Object.values(value).some(populated)); }
function positions(reference: Value): number[] {
  if (!Number.isSafeInteger(reference.end) || reference.end < 0) return unavailable();
  const begin = reference.window?.begin ?? 0, protectedItems: number[] = reference.window?.protected ?? [];
  if (!Number.isSafeInteger(begin) || begin < 0 || begin > reference.end
    || !Array.isArray(protectedItems) || protectedItems.some((index, ordinal) => !Number.isSafeInteger(index)
      || index < 0 || index >= begin || ordinal > 0 && protectedItems[ordinal - 1] >= index)) return unavailable();
  return [...protectedItems, ...Array.from({ length: reference.end - begin }, (_, index) => begin + index)];
}

function rebase(history: Value, selected: number[], end: number): Value {
  if (!history || !Array.isArray(history.updates) || !history.updates.length
    || history.updates.some((index: number, ordinal: number) => !Number.isSafeInteger(index) || index < 0 || index >= end
      || ordinal > 0 && history.updates[ordinal - 1] >= index)
    || Object.values(history.active ?? {}).some(index => !history.updates.includes(index))) return unavailable();
  const mapped = new Map(selected.map((index, ordinal) => [index, ordinal + 1]));
  return { ...cloneJson(history), updates: history.updates.filter((index: number) => mapped.has(index)).map((index: number) => mapped.get(index)),
    active: Object.fromEntries(Object.entries(history.active ?? {}).filter(([_kind, index]) => mapped.has(index as number))
      .map(([kind, index]) => [kind, mapped.get(index as number)])) };
}

export async function legacyNativeBranch(env: Env, storage: HistoryStore, response: Value, record: Value): Promise<void> {
  const point = response.legacy_branch_point, reference = point?.native;
  if (response.legacy_native_ready) {
    const target = await providerConfig(env, record.owner_id, record.pinned.model);
    const context = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, target);
    if (response.legacy_native_agent !== record.agent_id || response.legacy_native_provider_binding !== context.provider_binding
      || response.legacy_native_pin_hash !== context.pin_hash) return unavailable();
    return;
  }
  if (!reference) return;
  if (!['completed', 'incomplete'].includes(response.status) || record.pinned.model.protocol !== 'responses'
    || reference.source_session_id !== record.id || populated(record.pinned.workspace)
    || populated(record.pinned.tools) || populated(response.request.tools) || populated(response.bound_tools)
    || populated(response.conversation) || populated(response.attachments) || populated(response.programmatic)
    || populated(response.mcp_bindings) || populated(response.mcp_operation_keys) || populated(point.pending_calls)
    || populated(point.general_pending_calls) || point.workspace?.kind !== 'empty') return unavailable();
  const target = await providerConfig(env, record.owner_id, record.pinned.model);
  const context = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, target);
  if (target.protocol !== 'responses' || context.provider_binding !== reference.provider_binding) return unavailable();
  const meta = await storage.get<Value>(`native:${reference.generation}:meta`);
  if (!meta || meta.binding !== reference.provider_binding || !Number.isSafeInteger(meta.end) || meta.end < reference.end) return unavailable();
  const selected = positions(reference);
  const configuration = rebase(reference.configuration, selected, reference.end), runtime = rebase(reference.context, selected, reference.end);
  const stored = await readManyChunks(storage, selected.map(index => `native:${reference.generation}:entry:${index}`));
  const items = stored.map(bytes => bytes === undefined ? unavailable() : parseJson<Value>(decoder.decode(bytes)));
  const prefix = { type: 'message', role: 'system', content: [{ type: 'input_text', text: DYNAMIC_PREFIX }] };
  response.messages = inputMessages([prefix, ...items]);
  response.configuration_history = configuration;
  response.runtime_history = runtime;
  response.legacy_native_ready = true;
  response.legacy_native_provider_binding = context.provider_binding;
  response.legacy_native_pin_hash = context.pin_hash;
  response.legacy_native_agent = record.agent_id;
  delete response.legacy_history_instructions;
}
