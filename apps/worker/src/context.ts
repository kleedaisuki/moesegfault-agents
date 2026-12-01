import type { ResourceReservation } from './billing.js';
import { canonicalJson, stringifyJson, parseJson } from './json.js';
import type { Env } from './types.js';
import type { Model, Value } from './provider.js';
import type { TraceContext } from './telemetry.js';
import { countDeepSeek, countDeepSeekAnthropic } from './tokenizer.js';
import { expandCompactionContext, pinnedHash } from './auxiliary.js';
import { HttpError, readJson, sha256hex, seal, unseal } from './util.js';

export interface ContextMeasurement {
  input_tokens: number | null;
  reservation_input_tokens: number;
  threshold_tokens: number;
  should_compact: boolean;
  exceeds_window: boolean;
}
export interface PreparedContext {
  target: { base_url: string; protocol: string };
  body: Value;
  headers?: Record<string, string>;
  trace?: TraceContext;
}
const countFields = ['model', 'input', 'tools', 'tool_choice', 'parallel_tool_calls', 'text', 'reasoning', 'truncation', 'personality'] as const;
export async function countResponsesContext(model: Model, prepared: PreparedContext, signal?: AbortSignal): Promise<number> {
  if (prepared.target.protocol !== 'responses') throw new HttpError(422, 'token_count_unavailable', 'Exact counting requires a supported native model renderer');
  const body = Object.fromEntries(countFields.filter(name => Object.hasOwn(prepared.body, name)).map(name => [name, prepared.body[name]]));
  if (isDeepSeekContext(prepared)) return countDeepSeek(model.model, body);
  const headers = new Headers(prepared.headers);
  if (prepared.trace) headers.set('traceparent', prepared.trace.child().traceparent());
  const timeout = AbortSignal.timeout(30_000);
  let reply: Response;
  try {
    reply = await fetch(`${prepared.target.base_url.replace(/\/$/, '')}/responses/input_tokens`, {
      method: 'POST', headers, body: stringifyJson(body), redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new HttpError(503, timeout.aborted ? 'token_count_timeout' : 'token_count_provider_error');
  }
  if (reply.status !== 200) {
    await reply.body?.cancel();
    if ([404, 405, 501].includes(reply.status)) throw new HttpError(422, 'token_count_unavailable');
    if ([400, 422].includes(reply.status)) throw new HttpError(400, 'token_count_invalid_request');
    if (reply.status === 429) throw new HttpError(503, 'token_count_overloaded');
    throw new HttpError(503, 'token_count_provider_error');
  }
  let count: Value;
  try { count = await readJson<Value>(reply, 8 * 1024); }
  catch { throw new HttpError(502, 'token_count_invalid_response'); }
  if (count?.object !== 'response.input_tokens' || !Number.isSafeInteger(count.input_tokens) || count.input_tokens < 0) throw new HttpError(502, 'token_count_invalid_response');
  return count.input_tokens;
}
function isDeepSeekContext(prepared: PreparedContext): boolean {
  return new URL(prepared.target.base_url).hostname === 'api.deepseek.com';
}
export async function measureContext(model: Model, prepared: PreparedContext, percent = 80, exactNative = false, signal?: AbortSignal): Promise<ContextMeasurement> {
  const output = prepared.body.max_output_tokens ?? prepared.body.max_tokens ?? model.max_output_tokens;
  if (!Number.isSafeInteger(output) || output < 1 || output >= model.context_window) throw new HttpError(400,'invalid_output_limit');
  const available = model.context_window - output;
  const threshold = Math.min(available, Math.floor(model.context_window * percent / 100));
  let input: number | null = null;
  if (isDeepSeekContext(prepared)) {
    if (prepared.target.protocol === 'responses') input = await countDeepSeek(model.model,prepared.body);
    if (prepared.target.protocol === 'anthropic') {
      try { input = await countDeepSeekAnthropic(model.model,prepared.body); }
      catch(error) { if(!(error instanceof HttpError)||!['token_count_tool_unsupported','token_count_input_unsupported'].includes(error.code))throw error; }
    }
  }
  else if (exactNative && prepared.target.protocol === 'responses') input = await countResponsesContext(model, prepared, signal);
  return { input_tokens:input, reservation_input_tokens:input ?? available, threshold_tokens:threshold,
    should_compact:input !== null && input >= threshold, exceeds_window:input !== null && input > available };
}
export function requireContextRoom(measurement: ContextMeasurement): void {
  if (measurement.exceeds_window) throw new HttpError(400,'context_length_exceeded','The prepared input and requested output exceed the model context window');
}

export interface AutomaticCompaction {
  resource_hold?: ResourceReservation;
  completion_event?: string;
  protected_items?: Value[];
  response_instructions?: string;
  emit_item?: boolean;
  owner: string;
  session: string;
  response: string;
  agent: string;
  pinned: Value;
  source: Value[];
  protected_start: number;
  instructions: string;
  model: Model;
  controls?: Value;
}

export async function compactContextResult(env: Env, context: AutomaticCompaction): Promise<{items: Value[]; output: Value[]; usage: Value}> {
  const boundary = context.protected_start;
  if (!Number.isSafeInteger(boundary) || boundary < 1 || boundary > context.source.length) throw new HttpError(400,'compaction_no_historical_context','The active request cannot be compacted further');
  const historical = context.source.slice(0,boundary), protectedTail = context.source.slice(boundary);
  const hash = await sha256hex(canonicalJson({agent:context.agent,prefix:await pinnedHash(context.pinned),source:historical}));
  const operation = `cmp_${await sha256hex(`session-auto-compact-v1\0${context.owner}\0${context.session}\0${context.response}\0${hash}`)}`;
  const prepared = { owner:context.owner, operation, request_hash:hash, agent:context.agent,
    model:context.model, prefix_hash:await pinnedHash(context.pinned), instructions:context.response_instructions,
    protected:[{role:'system',content:context.instructions},...(context.protected_items ?? [])], messages:[], native_input:historical,
    retained:[], controls:Object.fromEntries(['prompt_cache_key','prompt_cache_options','prompt_cache_retention','service_tier'].filter(name => context.controls?.[name] !== undefined).map(name => [name, context.controls![name]])), resource_hold:context.resource_hold, completion_event:context.completion_event };
  const actor = env.MODEL_OPERATIONS.get(env.MODEL_OPERATIONS.idFromName(operation));
  const response = await actor.fetch('https://model-operation/compact',{method:'POST',headers:{'Content-Type':'application/json'},body:stringifyJson(prepared)});
  const body = parseJson<Value>(await response.text());
  if (!response.ok) throw new HttpError(response.status,body.error?.code ?? 'compaction_failed',body.error?.message ?? 'Automatic compaction could not complete');
  if (context.emit_item) {
    const ordinal = BigInt(context.completion_event?.split(':').at(-1) ?? '0');
    for (const item of body.output) if (item.type === 'compaction') {
      const state = await unseal(env.DATA_ENCRYPTION_KEY, `responses:compaction:${context.owner}:${item.id}`, item.encrypted_content.slice(6));
      item.id = `item_${context.resource_hold?.runId ?? context.response}_${18446744073709551615n - ordinal}_0`;
      item.encrypted_content = `mcmp1.${await seal(env.DATA_ENCRYPTION_KEY, `responses:compaction:${context.owner}:${item.id}`, state)}`;
    }
  }
  const expanded = await expandCompactionContext(env,context.owner,context.agent,prepared.prefix_hash,body.output);
  return {items:[...expanded.items,...protectedTail],output:body.output,usage:body.usage};
}
export async function compactContext(env: Env, context: AutomaticCompaction): Promise<Value[]> {
  return (await compactContextResult(env, context)).items;
}

export interface TruncatedContext<T extends PreparedContext> {
  prepared: T;
  measurement: ContextMeasurement;
  kept_indices: number[];
  cut: number;
}
export interface TruncationWindow {
  protected_start?: number;
  required?: readonly number[];
  obsolete?: readonly number[];
}
export function contextWindow(transitionHistories: Value[], protectedStart?: number): TruncationWindow {
  const required = new Set<number>(), updates = new Set<number>();
  for (const history of transitionHistories) if (history) {
    for (const index of Object.values(history.active) as number[]) required.add(index);
    for (const index of history.updates as number[]) updates.add(index);
  }
  return { protected_start: protectedStart, required: [...required], obsolete: [...updates].filter(index => !required.has(index)) };
}
function contextCall(item: Value): string | undefined {
  if (['function_call','custom_tool_call','computer_call','shell_call','local_shell_call','apply_patch_call'].includes(item.type)) return item.call_id ?? item.id;
  if (item.type === 'tool_search_call' && item.execution === 'client') return item.call_id;
  return item.type === 'mcp_approval_request' ? item.id : undefined;
}
function contextResult(item: Value): string | undefined {
  if (['function_call_output','custom_tool_call_output','computer_call_output','shell_call_output','apply_patch_call_output','tool_search_output'].includes(item.type)) return item.call_id;
  if (item.type === 'local_shell_call_output') return item.id;
  return item.type === 'mcp_approval_response' ? item.approval_request_id : undefined;
}
export async function truncateContext<T extends PreparedContext>(model: Model, prepared: T, window: TruncationWindow = {}, signal?: AbortSignal, localMeasurement?: ContextMeasurement): Promise<TruncatedContext<T>> {
  const source: Value[] = prepared.body.input;
  if (!Array.isArray(source)) throw new HttpError(400,'unsupported_generation_option','Automatic native truncation requires resolved input');
  const local = isDeepSeekContext(prepared);
  if (!local || prepared.body.truncation === 'auto') prepared = { ...prepared, body: { ...prepared.body, truncation: 'disabled' } };
  const original = local && localMeasurement?.input_tokens != null ? localMeasurement : await measureContext(model, prepared, 80, true, signal);
  const all = source.map((_,index)=>index);
  if (!original.exceeds_window) return {prepared,measurement:original,kept_indices:all,cut:0};
  if (original.input_tokens === null) throw new HttpError(422,'token_count_unavailable','Automatic truncation requires an exact context renderer');
  const required = new Set(window.required ?? []), obsolete = new Set(window.obsolete ?? []);
  let boundary = window.protected_start ?? source.length;
  if (!Number.isInteger(boundary)||boundary<0||boundary>source.length) throw new HttpError(500,'native_context_window_invalid');
  // A client result before the newest user message can close an older group.
  // Treat it and its call together, rather than pinning the prior group just
  // because its result arrived in the current request.
  for (let index = boundary; index < source.length; index++) {
    if (source[index].role === 'user' && !required.has(index) && !obsolete.has(index)) boundary = index;
  }
  const cuts: number[] = [], pending = new Set<string>(); let droppable = false;
  for (let index=0;index<source.length;index++) {
    const item=source[index], trusted = required.has(index) || obsolete.has(index), protectedItem=trusted || ['system','developer'].includes(item.role);
    if (droppable && !trusted && item.role==='user' && !pending.size && index<=boundary) cuts.push(index);
    const call=contextCall(item),result=contextResult(item);if(call)pending.add(call);if(result)pending.delete(result);
    droppable ||= !protectedItem;
  }
  if (!cuts.length) throw new HttpError(400,'context_length_exceeded');
  const selected = (cut: number): {prepared:T;indices:number[]} => {
    const indices=all.filter(index=>!obsolete.has(index)&&(index>=cut||['system','developer'].includes(source[index].role)||required.has(index)));
    const body = { ...prepared.body, input: indices.map(index => source[index]) };
    return {prepared:{...prepared,body},indices};
  };
  let upper=cuts.length-1,lower=0,best=selected(cuts[upper]),measured=await measureContext(model,best.prepared,80,true,signal);
  requireContextRoom(measured);
  while(lower<upper) {
    const middle=lower+Math.floor((upper-lower)/2),candidate=selected(cuts[middle]),count=await measureContext(model,candidate.prepared,80,true,signal);
    if (!count.exceeds_window) {upper=middle;best=candidate;measured=count;} else lower=middle+1;
  }
  return {prepared:best.prepared,measurement:measured,kept_indices:best.indices,cut:cuts[upper]};
}
