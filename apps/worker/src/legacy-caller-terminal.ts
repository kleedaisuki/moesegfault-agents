import { canonicalJson, cloneJson } from './json.js';
import { legacyBranch } from './legacy-branch.js';
import type { Value } from './provider.js';

export async function legacyCallerTerminal(data: Value, run: Value, response: Value): Promise<Value | undefined> {
  const output: Value[] = Array.isArray(response.output) ? response.output : response.output?.items ?? [];
  if (output.every(item => ['message', 'reasoning'].includes(item.type))) return {};
  if (output.some(item => !['message', 'function_call'].includes(item.type)) || !run.terminal
    || run.terminal.object !== 'response' || run.terminal.id !== response.id || run.terminal.status !== 'completed'
    || canonicalJson(run.terminal.output) !== canonicalJson(output)
    || run.terminal_error || response.cancel_requested || response.incomplete_reason || data.pending?.length
    || data.record.pinned.workspace || data.record.pinned.model.protocol === 'responses' || data.record.pinned.tools?.length
    || data.record.configuration?.tools?.length || Object.keys(run.registered_calls ?? {}).length
    || response.request.tools?.some((tool: Value) => tool.type !== 'function') || response.programmatic
    || response.general_pending_calls?.length || run.tool_dispatches?.length || response.branch_point?.native) return;
  const messages: Value[] = data.messages ?? [];
  let last = messages.length - 1;
  while (last >= 0 && messages[last].role !== 'assistant') last--;
  if (last < 0 || !response.branch_point) return;
  const calls: Value[] = messages[last].tool_calls ?? [];
  const pending = calls.filter(call => !messages.slice(last + 1).some(message => message.tool_call_id === call.id));
  const visible = output.filter(item => item.type === 'function_call');
  if (!pending.length || pending.length !== visible.length || new Set(pending.map(call => call.id)).size !== pending.length) return;
  for (const call of pending) {
    const item = visible.find(item => item.call_id === call.id);
    if (!item || item.name !== call.function?.name || item.arguments !== call.function.arguments
      || item.status !== 'completed' || !response.request.tools?.some((tool: Value) => tool.name === call.function.name)) return;
  }
  if (response.awaiting_calls?.length && canonicalJson(response.awaiting_calls) !== canonicalJson(pending)) return;
  const point = cloneJson(response.branch_point);
  if (point.pending_calls?.length && canonicalJson(point.pending_calls) !== canonicalJson(pending)) return;
  point.pending_calls = cloneJson(pending);
  const projected = { ...response, awaiting_calls: cloneJson(pending), branch_point: point };
  const branch = await legacyBranch(projected, data);
  if (!branch) return;
  return { ...branch, awaiting_calls: projected.awaiting_calls, branch_point: point, legacy_pending_client_tools: cloneJson(pending) };
}
