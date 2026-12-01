import { cloneJson, copyNumberSources } from './json.js';
import { canonicalProviderItem, canonicalProviderPart, canonicalProviderAnnotation, canonicalProviderLogprobs } from './public-items.js';
import type { Value } from './provider.js';

export interface NativeStreamSlot { index: number; id: string; raw: Value; done: boolean; hidden: boolean }
export interface NativeStreamRound { slots: Record<string, NativeStreamSlot>; native: Record<string, Value>; done: Record<string, boolean> }
export function streamRound(response: Value, round: number): NativeStreamRound {
  response.native_stream_rounds ??= {};
  return response.native_stream_rounds[round] ??= { slots: {}, native: {}, done: {} };
}
export function canonicalNativeId(response: string, round: number, ordinal: number): string { return `item_${response}_${round}_${ordinal}`; }


function select(value: Value, keys: readonly string[]): Value {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const projected = Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, cloneJson(value[key])]));
  copyNumberSources(value, projected);
  return projected;
}
function computerAction(value: Value): Value {
  const keys = ['type'];
  if (['click','double_click','move','scroll'].includes(value?.type)) keys.push('x','y');
  if (value?.type === 'click') keys.push('button','keys');
  if (['double_click','move','keypress','drag','scroll'].includes(value?.type)) keys.push('keys');
  if (value?.type === 'scroll') keys.push('scroll_x','scroll_y');
  if (value?.type === 'type') keys.push('text');
  const result = select(value, keys);
  if (Array.isArray(value?.path) && value.type === 'drag') result.path = value.path.map((point: Value) => select(point, ['x','y']));
  return result;
}

// Partial streamed calls are projections only; final paid receipts own validation.
function publicStreamItem(raw: Value, id: string): Value {
  const canonical = canonicalProviderItem(raw, id);
  if (canonical) return canonical;
  const item = select(raw, ['type','status','call_id']); item.id = id;
  if (raw.caller?.type === 'direct') item.caller = { type: 'direct' };
  switch (raw.type) {
    case 'computer_call':
      if (raw.action !== undefined) item.action = computerAction(raw.action);
      if (Array.isArray(raw.actions)) item.actions = raw.actions.map(computerAction);
      item.pending_safety_checks = Array.isArray(raw.pending_safety_checks) ? raw.pending_safety_checks.map((check: Value) => select(check, ['id','code','message'])) : [];
      break;
    case 'local_shell_call':
      if (raw.action !== undefined) item.action = select(raw.action, ['type','command','env','timeout_ms','user','working_directory']);
      break;
    case 'shell_call':
      if (raw.action !== undefined) item.action = select(raw.action, ['commands','timeout_ms','max_output_length']);
      if (raw.environment !== undefined) item.environment = raw.environment === null ? null : select(raw.environment, ['type']);
      break;
    case 'apply_patch_call':
      if (raw.operation !== undefined) item.operation = select(raw.operation, ['type','path','diff']);
      break;
  }
  return item;
}

export function projectNativeFrame(response: Value, round: number, event: Value, privateItem: (item: Value) => boolean): Value[] {
  if (!event.type?.startsWith('response.') || ['response.created','response.in_progress','response.completed','response.incomplete','response.failed','response.queued'].includes(event.type)) return [];
  const state = streamRound(response, round), ordinal = event.output_index ?? 0, key = String(ordinal);
  let slot = state.slots[key];
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    const raw = cloneJson(event.item);
    state.native[key] = raw;
    if (!slot) {
      slot = { index: response.output.length, id: canonicalNativeId(response.id, round, ordinal), raw, done: false, hidden: privateItem(raw) };
      state.slots[key] = slot;
      if (!slot.hidden) response.output.push(publicStreamItem(raw, slot.id));
    }
    slot.raw = raw;
    if (slot.hidden) return [];
    const item = publicStreamItem(raw, slot.id);
    response.output[slot.index] = item;
    if (event.type === 'response.output_item.done') {
      state.done[key] = true;
      // Callable output is checked against its final schema after its paid receipt.
      if (['function_call','custom_tool_call','computer_call','local_shell_call','shell_call','apply_patch_call'].includes(raw.type)) return [];
      slot.done = true;
    }
    return [{ type: event.type, output_index: slot.index, item }];
  }
  if (!slot || slot.hidden) return [];
  const item = response.output[slot.index], contentIndex = event.content_index ?? 0, summaryIndex = event.summary_index ?? 0;
  const fields: Value = { type: event.type, item_id: slot.id, output_index: slot.index };
  for (const name of ['content_index','summary_index','annotation_index','delta','text','refusal','arguments','input','name','namespace']) if (event[name] !== undefined) fields[name] = event[name];
  if (event.logprobs !== undefined) fields.logprobs = canonicalProviderLogprobs(event.logprobs);
  if (event.part) {
    const part = canonicalProviderPart(event.part);
    if (!part) return [];
    fields.part = part;
    const property = event.type.includes('summary_part') ? 'summary' : 'content', index = property === 'summary' ? summaryIndex : contentIndex;
    item[property] ??= []; item[property][index] = part;
  }
  if (event.annotation) {
    const annotation = canonicalProviderAnnotation(event.annotation);
    if (!annotation) return [];
    fields.annotation = annotation;
    item.content ??= []; item.content[contentIndex] ??= { type: 'output_text', text: '', annotations: [], logprobs: [] };
    item.content[contentIndex].annotations ??= [];
    item.content[contentIndex].annotations[event.annotation_index ?? item.content[contentIndex].annotations.length] = annotation;
  }
  if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
    item.content ??= []; item.content[contentIndex] ??= event.type.includes('refusal') ? { type: 'refusal', refusal: '' } : { type: 'output_text', text: '', annotations: [], logprobs: [] };
    const property = event.type.includes('refusal') ? 'refusal' : 'text';
    item.content[contentIndex][property] += event.delta ?? '';
  }
  if (event.type === 'response.reasoning_summary_text.delta') {
    item.summary ??= []; item.summary[summaryIndex] ??= { type: 'summary_text', text: '' }; item.summary[summaryIndex].text += event.delta ?? '';
  }
  if (event.type === 'response.function_call_arguments.delta') item.arguments = (item.arguments ?? '') + event.delta;
  if (event.type === 'response.custom_tool_call_input.delta') item.input = (item.input ?? '') + event.delta;
  if (!/^(response\.(content_part|output_text|refusal|reasoning_summary_part|reasoning_summary_text|function_call_arguments|custom_tool_call_input)\.(added|delta|done)|response\.output_text\.annotation\.added)$/.test(event.type)) return [];
  return [fields];
}
