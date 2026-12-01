import {closedLegacyImageTerminal,legacyImageTerminal} from './legacy-image-terminal.js';
import type { Env } from './types.js';
import { canonicalJson, cloneJson, numberSource, parseJson, stringifyJson } from './json.js';
import { completionItems, inputMessages, providerConfig, type Completion, type Value } from './provider.js';
import { canonicalProviderItem } from './public-items.js';
import { canonicalNativeId } from './native-stream.js';
import { createNativeItemContext, nativeItemDigest, nativeItemHandle, nativeItemToken, nativeOutputGeneration, openNativeItem, persistNativeOutput, readNativeItem } from './native-item-handles.js';
import { type RunReservation, settleRun, financialDatabase } from './billing.js';
import { reconcileLegacyTerminalFinance } from './legacy-finance.js';
import { preparedLegacyConversation } from './legacy-conversation.js';
import { legacyCallerTerminal } from './legacy-caller-terminal.js';
import { closedLegacyTimeDispatch, legacyTimeTerminal } from './legacy-time-terminal.js';
import { HttpError, sha256hex, encoder } from './util.js';

type LegacyOutcome = 'known_completion' | 'known_compaction' | 'unknown_completion' | 'unknown_compaction' | 'terminal_projection' | 'not_dispatched' | 'tool_recovery';
export interface LegacyRunMigration {
  version: 1;
  runId: string;
  responseId?: string;
  outcome: LegacyOutcome;
  diagnostic: string;
  original: Value;
  completionEvent: string;
  completion?: Completion;
  reservation?: RunReservation;
  canResumeCompletion: boolean;
}

export function isLegacyRun(run: unknown): run is Record<string, any> {
  if (!run || typeof run !== 'object') return false;
  const value = run as Record<string, unknown>;
  return typeof value.id === 'string' && !Object.hasOwn(value, 'response_id') && (Object.hasOwn(value, 'pending_completion') || Object.hasOwn(value, 'source_begin') || Object.hasOwn(value, 'admitted'));
}

function outcome(run: Value): LegacyOutcome {
  if (run.pending_compaction) return 'known_compaction';
  if (run.compaction_in_flight) return 'unknown_compaction';
  if (run.pending_completion) return 'known_completion';
  if (run.provider_in_flight) return 'unknown_completion';
  if (run.terminal || run.terminal_error || run.ended_at_ms != null) return 'terminal_projection';
  if (run.round > 0 || run.tool_dispatches?.length || run.response?.programmatic || run.response?.image_lifecycle || run.response?.awaiting_calls?.length || run.response?.general_pending_calls?.length) return 'tool_recovery';
  return 'not_dispatched';
}

async function completion(old: Value, identity: string, streamItem?: string, nativeIdentity?: {response:string;round:number}): Promise<Completion | undefined> {
  if (!old || !old.message || !old.usage) return undefined;
  const usage = old.usage;
  if (usage.reported !== true || ![usage.prompt_tokens, usage.completion_tokens, usage.cached_tokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const raw = old.native?.output;
  let output: Value[];
  if (raw) {
    if (!Array.isArray(raw) || !nativeIdentity) return undefined;
    output = [];
    for (const [ordinal,item] of raw.entries()) {
      const canonical = canonicalProviderItem(item, canonicalNativeId(nativeIdentity.response, nativeIdentity.round, ordinal));
      if (!canonical) return undefined;
      output.push(canonical);
    }
  } else output = completionItems(old.message);
  if (!old.native?.output) for (const [index, item] of output.entries()) item.id = index === 0 && item.type === 'message' && streamItem ? streamItem : `${item.type === 'message' ? 'msg' : 'fc'}_${await sha256hex(`${identity}:${index}`)}`;
  const messages = raw ? output.flatMap((item,ordinal) => inputMessages([item]).map(message => ({...message,_native_item:cloneJson(raw[ordinal])}))) : [cloneJson(old.message)];
  return { output: cloneJson(output), messages, usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, cached_tokens: usage.cached_tokens, reasoning_tokens: usage.reasoning_tokens ?? null, cache_write_tokens: usage.cache_write_tokens ?? null, ...(usage.cost == null ? {} : { cost: typeof usage.cost === 'number' ? numberSource(usage, 'cost') ?? String(usage.cost) : usage.cost }) }, provider_request_id: usage.provider_request_id, incomplete: old.native?.status === 'incomplete' || old.finish_reason === 'length', ...(old.native?.status === 'failed' ? { failed: true, error: old.native.error } : {}) };
}

export async function migrateLegacyRun(env: Env, owner: string, sessionId: string, run: Value): Promise<LegacyRunMigration> {
  if (!isLegacyRun(run)) throw new HttpError(409, 'not_a_legacy_run');
  const phase = outcome(run), responseId = run.response?.id;
  const base = run.response?.model_round_base;
  const event = base != null ? `response:${responseId}:round:${Math.max(0, run.round - base)}` : `round:${run.round ?? 0}`;
  const recovered: LegacyRunMigration = { version: 1, runId: run.id, ...(responseId ? { responseId } : {}), outcome: phase, diagnostic: phase.startsWith('unknown') ? 'provider_outcome_unknown' : 'legacy_execution_recovery_pending', original: cloneJson(run), completionEvent: event, canResumeCompletion: false };
  if (!run.pending_completion || phase !== 'known_completion') return recovered;
  recovered.completion = await completion(run.pending_completion, `${owner}:${sessionId}:${run.id}:${event}`, run.response?.stream_item, responseId ? {response:responseId,round:run.round??0} : undefined);
  const hold = await env.DB.prepare("SELECT id,request_hash,CAST(reserved_microusd AS TEXT) AS reserved_microusd,state FROM usage_reservations WHERE account_id=? AND session_id=? AND idempotency_key=?").bind(owner, sessionId, `completion:${run.id}:${event}`).first<{id:string;request_hash:string;reserved_microusd:string;state:string}>();
  const runHold = await env.DB.prepare('SELECT CAST(reserved_microusd AS TEXT) AS reserved_microusd FROM usage_reservations WHERE id=? AND account_id=? AND session_id=?').bind(run.id, owner, sessionId).first<{reserved_microusd:string}>();
  if (!hold || !runHold) { recovered.diagnostic = 'legacy_completion_reservation_missing'; return recovered; }
  const receipt = parseJson<Value>(hold.request_hash);
  if (!receipt.model || !Number.isSafeInteger(receipt.input_upper_bound) || !['reserved','settled'].includes(hold.state)) { recovered.diagnostic = 'legacy_completion_reservation_invalid'; return recovered; }
  recovered.reservation = { id: run.id, owner, sessionId, runId: run.id, reservedMicrousd: runHold.reserved_microusd, completionId: hold.id, completionEvent: event, model: cloneJson(receipt.model), inputTokensUpperBound: receipt.input_upper_bound, price: cloneJson(receipt.price), resourcePricingJson: env.RESOURCE_PRICING_JSON };
  const nativeTools = (run.pending_completion.message.tool_calls ?? []).length || recovered.completion?.output.some(item => !['message', 'reasoning'].includes(item.type));
  const bound = run.response?.bound_tools;
  const hasHosted = bound && Object.values(bound).some(value => value != null && (!Array.isArray(value) || value.length));
  const response = run.response;
  const pendingAuthority = response?.conversation || response?.attachments?.length || response?.awaiting_calls?.length || response?.general_pending_calls?.length || run.tool_dispatches?.length || response?.programmatic || response?.image_lifecycle;
  const pendingTerminal = response?.cancel_requested || response?.incomplete_reason || response?.deleted || response?.error || response?.stream_error || run.terminal || run.terminal_error || run.ended_at_ms != null;
  recovered.canResumeCompletion = !!recovered.completion && !nativeTools && !hasHosted && !pendingAuthority && !pendingTerminal;
  if (recovered.canResumeCompletion) recovered.diagnostic = run.pending_completion.native ? 'legacy_native_projection_pending' : 'legacy_known_completion_ready';
  return recovered;
}

async function recoverNativeProjection(env: Env, storage: DurableObjectStorage, data: Value, migration: LegacyRunMigration): Promise<boolean> {
  const raw = migration.original.pending_completion?.native?.output;
  if (!raw) return true;
  if (!migration.responseId || !migration.completion || !Number.isSafeInteger(migration.original.round) || migration.original.round < 0) return false;
  if (canonicalJson(migration.reservation?.model) !== canonicalJson(data.record.pinned.model)) return false;
  let context;
  try {
    const target = await providerConfig(env, data.record.owner_id, data.record.pinned.model);
    if (target.protocol !== 'responses') return false;
    context = await createNativeItemContext(data.record.owner_id, data.record.agent_id, data.record.pinned, target);
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
  const originalBinding = data.native_context?.history?.provider_binding;
  if (originalBinding && originalBinding !== context.provider_binding) return false;
  const round = migration.original.round;
  const ids: string[] = raw.map((_item: Value, ordinal: number) => canonicalNativeId(migration.responseId!, round, ordinal));
  const retainedKeys = new Set<string>();
  for (let start = 0; start < ids.length; start += 128) {
    const batch = await storage.get<unknown>(ids.slice(start, start + 128).map(id => `native:public:${id}`));
    for (const key of batch.keys()) retainedKeys.add(key);
  }
  const expected = await nativeOutputGeneration(data.record.id, migration.responseId, round);
  let foreignGeneration = false;
  for (const [ordinal,publicId] of ids.entries()) {
    if (!retainedKeys.has(`native:public:${publicId}`)) continue;
    const reference = await nativeItemHandle(storage,publicId);
    if (reference.provider_binding !== context.provider_binding || reference.response_id !== migration.responseId || reference.pin_hash !== context.pin_hash) return false;
    const retained = await readNativeItem(storage,data.record,reference);
    if (await nativeItemDigest(retained) !== await nativeItemDigest(raw[ordinal])) return false;
    foreignGeneration ||= reference.generation !== expected;
  }
  if (foreignGeneration && retainedKeys.size !== ids.length) return false;
  if (!foreignGeneration) await persistNativeOutput(storage,data.record,context,migration.responseId,round,raw,ids);
  for (const item of migration.completion.output) if (item.type === 'reasoning') {
    const token = await nativeItemToken(storage,env.DATA_ENCRYPTION_KEY,data.record.owner_id,item.id);
    if (canonicalJson(await openNativeItem(env.DATA_ENCRYPTION_KEY,context,item.id,token)) !== canonicalJson(await nativeItemHandle(storage,item.id))) return false;
    item.encrypted_content = token;
  }
  return true;
}

export async function settleLegacyKnownCompletion(env: Env, migration: LegacyRunMigration): Promise<void> {
  if (!migration.completion || !migration.reservation) throw new HttpError(409, migration.diagnostic);
  const completion = migration.completion;
  await settleRun(env, migration.reservation, { ...completion.usage, reported: true, reasoning_tokens: completion.usage.reasoning_tokens ?? undefined, cache_write_tokens: completion.usage.cache_write_tokens ?? undefined }, completion.provider_request_id);
}

export function legacyRunFence(migration: LegacyRunMigration): Value {
  return { version: 1, run_id: migration.runId, response_id: migration.responseId ?? null, phase: migration.outcome, error_code: migration.diagnostic, dispatch_replay_allowed: false, original_bytes: encoder.encode(stringifyJson(migration.original)).length };
}

export interface LegacyKnownAdoption {
  version: 1;
  source_hash: string;
  original_run: Value;
  response: Value;
  messages: Value[];
  journal_append: Value[];
  input_tokens: number;
  measured_messages: number;
  resource_hold_retained: boolean;
  model_settled: boolean;
  native_projection?: 1;
}

export interface LegacyTerminalAdoption {
  version: 1;
  source_hash: string;
  original_run: Value;
  response: Value;
  public_terminal: Value;
  public_terminal_retained: boolean;
  input_tokens: number;
  measured_messages: number;
  resource_hold_retained: boolean;
  resource_settled: boolean;
  model_reservations_pending: boolean;
  accounting_error: string | null;
}
const terminalRetryKey = 'legacy:terminal-pending';

export function terminalAuthority(run: Value, data: Value, requirePrepared = true): boolean {
  const response = run.response;
  if (!response || data.pending?.length || run.pending_completion || run.pending_compaction || run.provider_in_flight || run.compaction_in_flight) return false;
  const image = closedLegacyImageTerminal(run, data);
  if (requirePrepared && !preparedLegacyConversation(run) || response.programmatic || response.image_lifecycle && !image || response.awaiting_calls?.length || response.general_pending_calls?.length || run.tool_dispatches?.length && !image && !closedLegacyTimeDispatch(run, data)) return false;
  const bound = response.bound_tools;
  if (!image && bound && Object.values(bound).some(value => value != null && (!Array.isArray(value) || value.length))) return false;
  if (response.mcp_operation_keys?.length || response.mcp_approvals?.length || response.mcp_bindings && Object.keys(response.mcp_bindings).length) return false;
  return !!run.terminal || typeof run.terminal_error === 'string';
}

function terminalUsage(run: Value): Completion['usage'] {
  const total = run.total ?? {}, base = run.response.usage_base;
  const subtract = (key: string): number => Math.max(0, (total[key] ?? 0) - (base?.[key] ?? 0));
  return { input_tokens: subtract('prompt_tokens'), output_tokens: subtract('completion_tokens'), cached_tokens: subtract('cached_tokens'), reasoning_tokens: total.reasoning_tokens == null ? null : subtract('reasoning_tokens'), cache_write_tokens: total.cache_write_tokens == null ? null : subtract('cache_write_tokens') };
}

export async function adoptLegacyTerminal(env: Env, storage: DurableObjectStorage, data: Value, view: (response: Value) => Value): Promise<LegacyTerminalAdoption | undefined> {
  if (!isLegacyRun(data.run) || !terminalAuthority(data.run, data)) return undefined;
  const { readChunkJson, writeChunkJson } = await import('./persistence.js');
  const run = data.run, owner = data.record.owner_id, session = data.record.id;
  const sourceHash = await sha256hex(stringifyJson(run)), key = `legacy:terminal-adoption:${run.id}`;
  let adoption = await readChunkJson<LegacyTerminalAdoption>(storage, key);
  if (adoption && adoption.source_hash !== sourceHash) throw new HttpError(409, 'legacy_adoption_conflict');
  if (!adoption) {
    const retained = await readChunkJson<Value>(storage, `response:${run.response.id}`);
    const published = retained?.events?.some((event: Value) => ['response.completed','response.failed','response.incomplete','response.cancelled'].includes(event.type) && event.response?.id === run.response.id);
    const previous = cloneJson(run.response.conversation?.prepared && !published ? run.response : retained ?? run.response);
    if (run.response.conversation) previous.conversation = cloneJson(run.response.conversation);
    if (previous.deleted || previous.id !== run.response.id) return undefined;
    const route = await financialDatabase(env).prepare('SELECT request_hash FROM response_routes WHERE id=? AND account_id=? AND session_id=?').bind(previous.id, owner, session).first<{request_hash:string}>();
    if (!route) throw new HttpError(409, 'legacy_response_route_missing');
    const output = Array.isArray(previous.output) ? previous.output : previous.output?.items ?? [];
    const image = run.response.image_lifecycle ? await legacyImageTerminal(env, storage, data, run) : undefined;
    if (run.response.image_lifecycle && !image) return undefined;
    const caller = image ?? await legacyCallerTerminal(data, run, previous);
    if (!caller) return undefined;
    const time = !image && run.tool_dispatches?.length ? await legacyTimeTerminal(data, run, previous) : undefined;
    if (run.tool_dispatches?.length && !time && !image) return undefined;
    const failed = !run.terminal || !!previous.conversation?.publication_error;
    const status = previous.cancel_requested ? 'cancelled' : failed ? 'failed' : previous.incomplete_reason ? 'incomplete' : 'completed';
    const response: Value = { ...previous,request_hash:route.request_hash,output,usage:terminalUsage(run),run_id:run.id,round:run.round,messages:cloneJson(data.messages ?? []),provider_pending:false,execution_phase:'done',status,error:failed ? {code:previous.conversation?.publication_error ?? run.terminal_error} : null,completed_at:previous.completed_at ?? (run.ended_at_ms == null ? null : Math.floor(run.ended_at_ms / 1000)),events:previous.events ?? [],legacy_adoption:run.id };
    Object.assign(response, caller);
    if (time) Object.assign(response, time);
    const terminalEvent = [...response.events].reverse().find((event: Value) => event.type === `response.${status}` && event.response?.id === response.id || status === 'cancelled' && event.type === 'error' && event.code === 'response_cancelled');
    const retainedValue = run.terminal?.object === 'response' && run.terminal.id === response.id && run.terminal.status === status ? { ...cloneJson(run.terminal),completed_at:response.completed_at } : undefined;
    const publicTerminal = cloneJson(terminalEvent?.response ?? retainedValue ?? view(response));
    if (!terminalEvent) {
      let sequence = Math.max(response.next_sequence ?? 0, response.reserved_sequence_end ?? 0, 0);
      for (const event of response.events) sequence = Math.max(sequence, (event.sequence_number ?? -1) + 1);
      response.events.push(status === 'cancelled' ? {type:'error',sequence_number:sequence,code:'response_cancelled',message:'Response cancelled; retrieve its final state using the same response ID',param:null} : {type:`response.${status}`,sequence_number:sequence,response:cloneJson(publicTerminal)});
      response.next_sequence = sequence + 1;
    }
    adoption = {version:1,source_hash:sourceHash,original_run:cloneJson(run),response,public_terminal:publicTerminal,public_terminal_retained:!!terminalEvent || !!retainedValue,input_tokens:data.input_tokens ?? 0,measured_messages:data.measured_messages ?? data.messages?.length ?? 0,resource_hold_retained:!!run.admitted,resource_settled:false,model_reservations_pending:false,accounting_error:null};
    await writeChunkJson(storage, key, adoption);
  }
  await reconcileLegacyTerminalFinance(env, data, adoption);
  await writeChunkJson(storage, key, adoption);
  if (adoption.resource_hold_retained || adoption.model_reservations_pending) await storage.put(terminalRetryKey, run.id);
  else if (await storage.get<string>(terminalRetryKey) === run.id) await storage.delete(terminalRetryKey);
  return adoption;
}

export async function reconcileLegacyTerminal(env: Env, storage: DurableObjectStorage, data: Value, view: (response: Value) => Value): Promise<LegacyTerminalAdoption | undefined> {
  const runId = await storage.get<string>(terminalRetryKey);
  if (!runId) return undefined;
  const { readChunkJson, writeChunkJson } = await import('./persistence.js');
  const adoption = await readChunkJson<LegacyTerminalAdoption>(storage, `legacy:terminal-adoption:${runId}`);
  if (!adoption || adoption.original_run.id !== runId) throw new HttpError(409, 'legacy_terminal_adoption_missing');
  if (adoption.source_hash !== await sha256hex(stringifyJson(adoption.original_run))) throw new HttpError(409, 'legacy_adoption_conflict');
  // Admission already committed this terminal authority; drained handoff queues
  // and a later configuration are not inputs to its financial reconciliation.
  await reconcileLegacyTerminalFinance(env, data, adoption);
  await writeChunkJson(storage, `legacy:terminal-adoption:${runId}`, adoption);
  if (!adoption.resource_hold_retained && !adoption.model_reservations_pending) await storage.delete(terminalRetryKey);
  return adoption;
}

function aggregateUsage(previous: Value, current: Completion['usage']): Completion['usage'] {
  const reported = !!previous?.reported || (previous?.prompt_tokens ?? 0) > 0 || (previous?.completion_tokens ?? 0) > 0;
  const detail = (key: string, value: number | null): number | null => !reported ? value : previous?.[key] == null || value == null ? null : previous[key] + value;
  return { input_tokens: (previous?.prompt_tokens ?? 0) + current.input_tokens, output_tokens: (previous?.completion_tokens ?? 0) + current.output_tokens, cached_tokens: (previous?.cached_tokens ?? 0) + current.cached_tokens, reasoning_tokens: detail('reasoning_tokens', current.reasoning_tokens), cache_write_tokens: detail('cache_write_tokens', current.cache_write_tokens) };
}
function appendKnownEvents(response: Value, completion: Completion, view: (response: Value) => Value): void {
  const events: Value[] = response.events;
  let sequence = Math.max(response.next_sequence ?? 0, response.reserved_sequence_end ?? 0, 0);
  for (const event of events) sequence = Math.max(sequence, (event.sequence_number ?? -1) + 1);
  const append = (event: Value): void => { events.push({ ...event, sequence_number: sequence++ }); };
  for (const item of completion.output) {
    const index = response.output.findIndex((current: Value) => current.id === item.id);
    const outputIndex = index < 0 ? response.output.length : index;
    if (index < 0) response.output.push(cloneJson(item)); else response.output[index] = cloneJson(item);
    if (!events.some(event => event.type === 'response.output_item.added' && event.item?.id === item.id)) append({ type: 'response.output_item.added', output_index: outputIndex, item: { ...item, ...(Object.hasOwn(item,'status') ? {status:'in_progress'} : {}), ...(item.type === 'message' ? {content:[]} : item.type === 'reasoning' ? {summary:[]} : {}) } });
    for (const [contentIndex, part] of (item.type === 'message' ? item.content ?? [] : []).entries()) {
      if (!events.some(event => event.type === 'response.content_part.added' && event.item_id === item.id && event.content_index === contentIndex)) append({ type: 'response.content_part.added', item_id: item.id, output_index: outputIndex, content_index: contentIndex, part: { ...part, ...(part.type === 'output_text' ? { text: '' } : {}) } });
      if (part.type === 'output_text') {
        const streamed = events.filter(event => event.type === 'response.output_text.delta' && event.item_id === item.id && event.content_index === contentIndex).map(event => event.delta).join('');
        if (part.text.startsWith(streamed) && part.text.length > streamed.length) append({ type: 'response.output_text.delta', item_id: item.id, output_index: outputIndex, content_index: contentIndex, delta: part.text.slice(streamed.length), logprobs: part.logprobs ?? [] });
        if (!events.some(event => event.type === 'response.output_text.done' && event.item_id === item.id && event.content_index === contentIndex)) append({ type: 'response.output_text.done', item_id: item.id, output_index: outputIndex, content_index: contentIndex, text: part.text, logprobs: part.logprobs ?? [] });
      }
      if (!events.some(event => event.type === 'response.content_part.done' && event.item_id === item.id && event.content_index === contentIndex)) append({ type: 'response.content_part.done', item_id: item.id, output_index: outputIndex, content_index: contentIndex, part });
    }
    for (const [summaryIndex,part] of (item.type === 'reasoning' ? item.summary ?? [] : []).entries()) {
      if (part.type !== 'summary_text') continue;
      const fields = {item_id:item.id,output_index:outputIndex,summary_index:summaryIndex};
      const has = (type: string): boolean => events.some(event => event.type === type && event.item_id === item.id && event.summary_index === summaryIndex);
      if (!has('response.reasoning_summary_part.added')) append({type:'response.reasoning_summary_part.added',...fields,part:{type:'summary_text',text:''}});
      const streamed = events.filter(event => event.type === 'response.reasoning_summary_text.delta' && event.item_id === item.id && event.summary_index === summaryIndex).map(event=>event.delta).join('');
      if (part.text.startsWith(streamed) && part.text.length > streamed.length) append({type:'response.reasoning_summary_text.delta',...fields,delta:part.text.slice(streamed.length)});
      if (!has('response.reasoning_summary_text.done')) append({type:'response.reasoning_summary_text.done',...fields,text:part.text});
      if (!has('response.reasoning_summary_part.done')) append({type:'response.reasoning_summary_part.done',...fields,part});
    }
    if (!events.some(event => event.type === 'response.output_item.done' && event.item?.id === item.id)) append({ type: 'response.output_item.done', output_index: outputIndex, item });
  }
  append({ type: `response.${response.status}`, response: view(response) });
  response.next_sequence = sequence;
}

export async function adoptLegacyKnownCompletion(env: Env, storage: DurableObjectStorage, data: Value, view: (response: Value) => Value): Promise<LegacyKnownAdoption | undefined> {
  if (!isLegacyRun(data.run) || data.pending?.length) return undefined;
  const migration = await migrateLegacyRun(env, data.record.owner_id, data.record.id, data.run);
  if (!migration.canResumeCompletion || !migration.responseId || !migration.completion || !migration.reservation) return undefined;
  const { readChunkJson, writeChunkJson } = await import('./persistence.js');
  const { endExecution } = await import('./billing.js');
  const sourceHash = await sha256hex(stringifyJson(migration.original)), key = `legacy:known-completion-adoption:${migration.runId}`;
  let adoption = await readChunkJson<LegacyKnownAdoption>(storage, key);
  if (adoption && adoption.source_hash !== sourceHash) throw new HttpError(409, 'legacy_adoption_conflict');
  const native = !!migration.original.pending_completion?.native?.output;
  if (native && adoption && adoption.native_projection !== 1) return undefined;
  if (native && !await recoverNativeProjection(env,storage,data,migration)) return undefined;
  if (!adoption) {
    const previous = cloneJson(migration.original.response), completion = migration.completion;
    const route = await env.DB.prepare('SELECT request_hash FROM response_routes WHERE id=? AND account_id=? AND session_id=?').bind(migration.responseId, data.record.owner_id, data.record.id).first<{request_hash:string}>();
    if (!route) throw new HttpError(409, 'legacy_response_route_missing');
    const response: Value = { ...previous, request_hash: route.request_hash, output: Array.isArray(previous.output) ? previous.output : previous.output?.items ?? [], events: previous.events ?? [], messages: [...cloneJson(data.messages ?? []), ...cloneJson(completion.messages)], usage: aggregateUsage(previous.usage, completion.usage), run_id: migration.runId, round: migration.original.round, completed_at: Math.floor(Date.now() / 1000), execution_phase: 'done', provider_pending: false, status: completion.failed ? 'failed' : completion.incomplete ? 'incomplete' : 'completed', error: completion.failed ? { code: completion.error?.code ?? 'provider_error' } : null, legacy_adoption: migration.runId };
    appendKnownEvents(response, completion, view);
    const portable = cloneJson(migration.original.pending_completion.message), messages = [...cloneJson(data.messages ?? []),portable];
    adoption = { version: 1, source_hash: sourceHash, original_run: cloneJson(migration.original), response, messages, journal_append: [portable], input_tokens: completion.usage.input_tokens + completion.usage.output_tokens, measured_messages: messages.length, resource_hold_retained: true, model_settled: false, ...(native ? {native_projection:1} : {}) };
    await writeChunkJson(storage, key, adoption);
  }
  if (adoption.input_tokens === undefined) {
    adoption.input_tokens = migration.completion.usage.input_tokens + migration.completion.usage.output_tokens;
    adoption.measured_messages = adoption.messages.length;
    await writeChunkJson(storage, key, adoption);
  }
  if (!adoption.model_settled) {
    await settleLegacyKnownCompletion(env, migration);
    await endExecution(env, migration.reservation);
    adoption.model_settled = true;
    await writeChunkJson(storage, key, adoption);
  }
  return adoption;
}
