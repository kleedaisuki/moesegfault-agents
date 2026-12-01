import { canonicalJson, parseJson } from './json.js';
import { legacyBranch } from './legacy-branch.js';
import type { Value } from './provider.js';
import { encoder } from './util.js';

export function closedLegacyTimeDispatch(run: Value, data: Value): boolean {
  const response = run.response, point = response?.branch_point, journal: Value[] = data.journal ?? [];
  const keys: string[] = run.tool_dispatches ?? [];
  const tools: Value[] = data.record.configuration?.tools ?? data.record.pinned.tools ?? [];
  if (!keys.length || new Set(keys).size !== keys.length || !tools.length || tools.some(tool => tool.name !== 'time' || tool.execution !== 'harness')
    || data.record.pinned.workspace || data.record.pinned.model.protocol === 'responses' || response?.programmatic
    || !run.terminal || run.terminal.id !== response?.id || run.terminal.object !== 'response' || run.terminal.status !== 'completed'
    || run.terminal_error || run.pending_completion || run.pending_compaction || run.provider_in_flight || run.compaction_in_flight
    || data.pending?.length || response.cancel_requested || response.incomplete_reason || response.awaiting_calls?.length || response.general_pending_calls?.length
    || !Number.isSafeInteger(run.ended_at_ms) || run.ended_at_ms < run.started_at_ms
    || !Number.isSafeInteger(run.source_begin) || run.source_begin < 0 || !point || point.native
    || point.source_session_id !== data.record.id || point.response_id !== response.id || point.workspace?.kind !== 'empty'
    || !Number.isSafeInteger(point.source_end) || point.source_end > journal.length || point.source_end < run.source_begin
    || point.excluded_source_ranges?.length || point.pending_calls?.length || point.general_pending_calls?.length) return false;
  const pending = new Map<string,string>(), completed = new Set<string>();
  let round = 0;
  for (const message of journal.slice(run.source_begin, point.source_end)) {
    if (message.role === 'assistant') {
      if (pending.size) return false;
      round++;
      for (const call of message.tool_calls ?? []) {
        if (call.type !== 'function' || call.function?.name !== 'time' || typeof call.id !== 'string' || pending.has(call.id)) return false;
        let args: unknown;
        try { args = parseJson(call.function.arguments); } catch { return false; }
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return false;
        pending.set(call.id, `${encoder.encode(run.id).length}:${run.id}:${round}:${encoder.encode(call.id).length}:${call.id}`);
      }
    }
    if (message.role !== 'tool') continue;
    const execution = pending.get(message.tool_call_id);
    if (!execution) return false;
    let result: Value;
    try { result = parseJson(message.content); } catch { return false; }
    if (!result || typeof result.utc !== 'string' || !Number.isSafeInteger(result.unix_ms) || result.unix_ms < 0) return false;
    completed.add(execution); pending.delete(message.tool_call_id);
  }
  return !pending.size && round === run.round && completed.size === keys.length && keys.every(key => completed.has(key));
}

export async function legacyTimeTerminal(data: Value, run: Value, response: Value): Promise<Value | undefined> {
  if (!closedLegacyTimeDispatch(run, data)) return;
  const output: Value[] = Array.isArray(response.output) ? response.output : response.output?.items ?? [];
  if (output.some(item => item.type !== 'message') || canonicalJson(output) !== canonicalJson(run.terminal.output)) return;
  const projection = await legacyBranch(response, data);
  return projection && !projection.legacy_pending_messages.length ? projection : undefined;
}
