import { canonicalJson, cloneJson, parseJson, stringifyJson } from './json.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import { legacyNativeBranch } from './legacy-native-branch.js';
import { isLegacyRun } from './legacy-session.js';
import { reconcileLegacyTerminalFinance, type LegacyTerminalFinance } from './legacy-finance.js';
import { requireLegacyProgrammaticContinuation } from './legacy-programmatic.js';
import { validateProgrammaticValue, type ProgramGrant } from './tools/programmatic.js';
import { HttpError, encoder, now, sha256hex } from './util.js';
import type { Env } from './types.js';
import { providerConfig, type Value } from './provider.js';
import { createNativeItemContext } from './native-item-handles.js';

export interface LegacyProgrammaticSuccessor {
  version: 1;
  original_run: Value;
  request_hash: string;
  response: Value;
  messages: Value[];
  journal: Value[];
  input_tokens: number;
  measured_messages: number;
  input_revision: number;
  accepted_at: number;
  program_key: string;
  program: Value;
}
const pointer = (run: string): string => `legacy:programmatic-successor:${run}`;
const key = (response: string): string => `legacy:programmatic-acceptance:${response}`;
function populated(value: Value): boolean {
  if (value == null || value === false) return false;
  return typeof value !== 'object' || Object.values(value).some(populated);
}
export function supportsLegacyProgrammaticSuccessor(data: Value, response: Value): boolean {
  const run = data?.run, record = data?.record;
  return isLegacyRun(run) && run.response?.id === response.id && !!response.programmatic
    && record.pinned.model.protocol === 'responses' && record.context_layout === 'dynamic_v2' && !!data.native_context
    && !populated(record.pinned.workspace) && !populated(record.pinned.tools) && !populated(record.configuration?.tools)
    && !populated(data.pending) && !run.pending_completion && !run.pending_compaction && !run.provider_in_flight
    && !run.compaction_in_flight && !run.terminal && !run.terminal_error && run.ended_at_ms == null
    && !response.conversation && !populated(response.attachments) && !populated(response.bound_tools)
    && !populated(response.mcp_bindings) && !populated(response.mcp_operation_keys) && !populated(response.mcp_approvals)
    && !populated(response.discovery?.search) && !populated(response.discovery?.server_receipts)
    && !populated(response.discovery?.pending_search) && !(response.discovery?.entries ?? []).some((entry: Value) => entry.deferred || entry.key?.namespace)
    && !populated(response.request.context_management);
}
function invalid(code: string): never { throw new HttpError(400, 'invalid_programmatic_output', code); }

async function acceptOutputs(program: Value, input: Value[]): Promise<Value> {
  if (!Array.isArray(input) || !input.length || input.length > 64) return invalid('invalid_programmatic_output');
  const next = cloneJson(program), seen = new Set<string>();
  for (const item of input) {
    const call = next.calls.find((entry: Value) => entry.call_id === item.call_id);
    if (!call || seen.has(item.call_id)) return invalid('program_call_not_found');
    seen.add(item.call_id);
    const grant = next.policy.find((entry: Value) => canonicalJson(entry.path) === canonicalJson(call.path));
    if (!grant || !['client_function', 'client_custom'].includes(grant.target?.type)) return invalid('program_call_not_client_pending');
    const kind = grant.target.type === 'client_custom' ? 'custom' : 'function';
    if (item.type !== (kind === 'custom' ? 'custom_tool_call_output' : 'function_call_output')
      || item.caller?.type !== 'program' || item.caller.caller_id !== program.call_id
      || item.status !== undefined && item.status !== 'completed') return invalid('program_output_caller_mismatch');
    if (!['client_pending', 'completed'].includes(call.state?.state)) return invalid('program_call_not_client_pending');
    if (typeof item.output !== 'string' && !Array.isArray(item.output)) return invalid('invalid_programmatic_output');
    let result = item.output;
    if (typeof result === 'string') { try { result = parseJson(result); } catch {} }
    const projected: ProgramGrant = { path: grant.path, kind, target: 'client', declaration: grant.declaration };
    try { await validateProgrammaticValue(projected, result, true); }
    catch (error) { if (error instanceof HttpError) return invalid(error.code); throw error; }
    if (call.state.state === 'completed') {
      if (canonicalJson(call.state.result) !== canonicalJson(result)) return invalid('program_result_conflict');
      continue;
    }
    if (encoder.encode(stringifyJson(next.calls)).length + encoder.encode(stringifyJson(result)).length > 4 * 1024 * 1024) return invalid('program_journal_limit');
    call.state = { state: 'completed', result, resolution_order: next.resolution_count++ };
  }
  if (next.calls.some((call: Value) => call.state.state === 'client_pending')) return invalid('program_call_missing_output');
  next.phase = { state: 'incomplete', code: 'program_runtime_expired' };
  return next;
}

export async function recoverLegacyProgrammaticSuccessor(storage: DurableObjectStorage, data: Value): Promise<LegacyProgrammaticSuccessor | undefined> {
  if (!isLegacyRun(data?.run)) return;
  const response = await storage.get<string>(pointer(data.run.id));
  if (!response) return;
  const saved = await readChunkJson<LegacyProgrammaticSuccessor>(storage, key(response));
  if (!saved || saved.original_run.id !== data.run.id) throw new HttpError(409, 'program_operation_corrupt');
  return saved;
}

export async function adoptLegacyProgrammaticSuccessor(env: Env, storage: DurableObjectStorage, data: Value, envelope: Value, view: (response: Value) => Value): Promise<LegacyProgrammaticSuccessor | undefined> {
  const old = data?.run?.response;
  if (!old || envelope.request.previous_response_id !== old.id || !supportsLegacyProgrammaticSuccessor(data, old)) return;
  requireLegacyProgrammaticContinuation(data, old);
  const retained = await recoverLegacyProgrammaticSuccessor(storage, data);
  if (retained) {
    if (retained.response.id !== envelope.response_id || retained.request_hash !== envelope.request_hash) throw new HttpError(409, 'program_result_conflict');
    return retained;
  }
  const run = data.run, record = data.record, pause = old.programmatic;
  const program = await readChunkJson<Value>(storage, `${pause.operation}:state`), operation = await readChunkJson<Value>(storage, pause.operation);
  if (!program || !operation || program.scope?.owner !== record.owner_id || program.scope?.session !== record.id
    || program.scope.response !== old.id || program.phase?.state !== 'waiting' || !Array.isArray(program.policy)
    || !Array.isArray(program.calls) || await sha256hex(stringifyJson(program.code)) !== program.code_hash) throw new HttpError(409, 'program_operation_corrupt');
  const assistant = [...data.messages].reverse().find((message: Value) => message.role === 'assistant');
  const call = assistant?.tool_calls?.length === 1 ? assistant.tool_calls[0] : undefined;
  if (!call || call.function.name !== '__agents_program' || operation.arguments_hash !== await sha256hex(call.function.arguments)) throw new HttpError(409, 'program_operation_corrupt');
  const execution = `${encoder.encode(run.id).length}:${run.id}:${run.round}:${encoder.encode(call.id).length}:${call.id}`;
  const expectedKey = `programmatic:${await sha256hex(stringifyJson([record.owner_id, record.id, execution]))}`;
  if (expectedKey !== pause.operation) throw new HttpError(409, 'program_operation_corrupt');
  const next = await acceptOutputs(program, envelope.request.input);
  const parent = await env.DB.prepare('SELECT state,execution_finished_at,request_hash,CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id=?').bind(run.id, record.owner_id, record.id).first<Value>();
  if (!parent || parent.state !== 'reserved' || parent.execution_finished_at != null) throw new HttpError(409, 'program_not_active');
  const event = `response:${envelope.response_id}:round:0`;
  if (await env.DB.prepare('SELECT id FROM usage_reservations WHERE account_id=? AND idempotency_key=?').bind(record.owner_id, `completion:${run.id}:${event}`).first()) throw new HttpError(409, 'program_operation_corrupt');
  const projected = { ...cloneJson(old), status: 'completed', request: { ...old.request, tools: [] }, programmatic: undefined,
    bound_tools: {}, legacy_branch_point: { ...old.branch_point, native: data.native_context.history, workspace: { kind: 'empty' }, pending_calls: [], general_pending_calls: [] } };
  await legacyNativeBranch(env, storage, projected, record);
  const nativeContext = await createNativeItemContext(record.owner_id, record.agent_id, record.pinned, await providerConfig(env, record.owner_id, record.pinned.model));
  const result = canonicalJson({ error: { code: 'program_runtime_expired' } });
  const summary = canonicalJson({ program_call_id: program.call_id, status: 'incomplete', result,
    billing_pending: !!operation.metering_gap || !!operation.native_receipt && !operation.capacity_receipt });
  const portable = { role: 'tool', tool_call_id: call.id, content: summary, tool_calls: [] };
  const raw = { type: 'function_call_output', call_id: call.id, output: [{ type: 'input_text', text: summary }] };
  const input = cloneJson(envelope.request.input), acceptedAt = now();
  const output = { type: 'program_output', id: `progout_${program.item_id.slice(5)}`, call_id: program.call_id, status: 'incomplete', result };
  const response: Value = { id: envelope.response_id, request: cloneJson(envelope.request), execution_request: cloneJson(envelope.request), request_hash: envelope.request_hash,
    run_id: run.id, run_request_hash: parent.request_hash, run_resource: { id: run.id, owner: record.owner_id, sessionId: record.id, runId: run.id, reservedMicrousd: parent.amount, resourcePricingJson: env.RESOURCE_PRICING_JSON },
    round: run.round, legacy_model_round_base: run.round, legacy_programmatic_cold_adoption: run.id, legacy_undispatched_adoption: run.id,
    created_at: Math.floor(acceptedAt / 1000), completed_at: null, status: 'in_progress', error: null, output: [], events: [],
    input_items: input, messages: [...projected.messages, { ...portable, _native_item: raw }], source_messages: [],
    usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0 },
    execution_phase: 'model', provider_pending: false, completion_receipt: null, pinned_snapshot: cloneJson(record.pinned), configuration_snapshot: cloneJson(record.configuration ?? null),
    configuration_history: projected.configuration_history, runtime_history: projected.runtime_history, native_append_boundary: projected.messages.length,
    active_source_begin: projected.messages.length, native_item_context: nativeContext,
    legacy_native_ready: true, legacy_native_agent: record.agent_id, legacy_native_provider_binding: projected.legacy_native_provider_binding,
    legacy_native_pin_hash: projected.legacy_native_pin_hash, started_at_ms: acceptedAt - (run.worker_duration_ms ?? 0), traceparent: envelope.traceparent };
  const eventPush = (value: Value): void => { response.events.push({ ...cloneJson(value), sequence_number: response.events.length }); };
  eventPush({ type: 'response.created', response: view(response) });
  eventPush({ type: 'response.in_progress', response: view(response) });
  response.output.push(output);
  eventPush({ type: 'response.output_item.added', output_index: 0, item: output });
  eventPush({ type: 'response.output_item.done', output_index: 0, item: output });
  const adoption: LegacyProgrammaticSuccessor = { version: 1, original_run: cloneJson(run), request_hash: envelope.request_hash, response,
    messages: [...cloneJson(data.messages), portable], journal: [...cloneJson(data.journal), portable], input_tokens: data.input_tokens ?? 0,
    measured_messages: data.measured_messages ?? 0, input_revision: record.input_revision + 1, accepted_at: acceptedAt, program_key: pause.operation, program: next };
  await storage.transaction(async transaction => {
    const previous = await transaction.get<string>(pointer(run.id));
    if (previous && previous !== response.id) throw new HttpError(409, 'program_result_conflict');
    await writeChunkJson(transaction, `${pause.operation}:state`, next);
    await writeChunkJson(transaction, key(response.id), adoption);
    await transaction.put(pointer(run.id), response.id);
  });
  return adoption;
}

interface Finance extends LegacyTerminalFinance { owner: string; session: string }
const financeKey = (run: string): string => `legacy:programmatic-finance:${run}`;
const pendingPrefix = 'legacy:programmatic-finance-pending:';
export async function finishLegacyProgrammaticSuccessor(env: Env, storage: DurableObjectStorage, data: Value, response: Value): Promise<boolean> {
  let finance = await readChunkJson<Finance>(storage, financeKey(response.run_id));
  if (!finance || finance.original_run.id !== response.run_id) {
    const adoption = await readChunkJson<LegacyProgrammaticSuccessor>(storage, key(response.id));
    if (!adoption) throw new HttpError(409, 'program_operation_corrupt');
    const duration = response.request.background ? adoption.original_run.worker_duration_ms ?? 0 : response.run_elapsed_ms;
    const run = { ...cloneJson(adoption.original_run), ended_at_ms: now(), worker_attached: false, worker_duration_ms: duration };
    finance = { owner: data.record.owner_id, session: data.record.id, original_run: run, resource_hold_retained: true, resource_settled: false, model_reservations_pending: false, accounting_error: null };
  }
  await reconcileLegacyTerminalFinance(env, data, finance);
  await writeChunkJson(storage, financeKey(response.run_id), finance);
  const pending = finance.resource_hold_retained || finance.model_reservations_pending;
  if (pending) await storage.put(`${pendingPrefix}${response.run_id}`, response.run_id);
  else await storage.delete(`${pendingPrefix}${response.run_id}`);
  return pending;
}

export async function reconcileLegacyProgrammaticFinance(env: Env, storage: DurableObjectStorage, data: Value): Promise<boolean | undefined> {
  let startAfter: string | undefined, pending = false, checked = false;
  for (;;) {
    const batch = await storage.list<string>({ prefix: pendingPrefix, limit: 128, ...(startAfter ? { startAfter } : {}) });
    if (!batch.size) return checked ? pending : undefined;
    checked = true;
    for (const [marker, runId] of batch) {
      const finance = await readChunkJson<Finance>(storage, financeKey(runId));
      if (!finance || finance.owner !== data.record.owner_id || finance.session !== data.record.id || finance.original_run.id !== runId) throw new HttpError(409, 'program_operation_corrupt');
      await reconcileLegacyTerminalFinance(env, data, finance);
      await writeChunkJson(storage, financeKey(runId), finance);
      if (finance.resource_hold_retained || finance.model_reservations_pending) pending = true;
      else await storage.delete(marker);
    }
    startAfter = [...batch.keys()].at(-1);
    if (batch.size < 128) return pending;
  }
}
