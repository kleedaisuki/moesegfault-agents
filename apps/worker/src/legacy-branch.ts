import { cloneJson } from './json.js';
import { pinnedHash } from './auxiliary.js';
import { HttpError } from './util.js';
import type { Value } from './provider.js';

export function legacyTerminal(response: Value): Value | undefined {
  return response.events?.findLast((event: Value) =>
    ['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)
    && event.response?.id === response.id && event.response.status === response.status)?.response;
}

function projectHistory(journal: Value[]): { messages: Value[]; pending: Value[] } {
  const messages: Value[] = [], pending: Value[] = [], calls = new Set<string>();
  for (const message of journal) {
    if (message.role === 'system' || message.role === 'developer') continue;
    if (message.role === 'user' && calls.size) { pending.push(message); continue; }
    if (message.role === 'assistant') {
      if (calls.size) throw new HttpError(409, 'response_branch_tool_group_incomplete');
      for (const call of message.tool_calls ?? []) calls.add(call.id);
    }
    if (message.role === 'tool' && !calls.delete(message.tool_call_id)) throw new HttpError(409, 'response_branch_tool_group_invalid');
    messages.push(message);
    if (!calls.size) messages.push(...pending.splice(0));
  }
  return { messages, pending };
}

export async function legacyBranch(response: Value, data: Value): Promise<Value | undefined> {
  const point = response.branch_point;
  if (!point) return;
  const journal: Value[] = data.journal ?? [];
  if (point.response_id !== response.id || point.source_session_id !== data.record.id
    || point.pin_hash !== await pinnedHash(data.record.pinned)
    || !Number.isSafeInteger(point.source_end) || point.source_end < 0 || point.source_end > journal.length) {
    throw new HttpError(409, 'response_branch_boundary_corrupt');
  }
  const ranges: Value[] = point.excluded_source_ranges ?? [];
  if (ranges.some(range => !Number.isSafeInteger(range.begin) || !Number.isSafeInteger(range.end)
    || range.begin < 0 || range.begin > range.end || range.end > point.source_end)) throw new HttpError(409, 'response_branch_source_range_invalid');
  const source = journal.slice(0, point.source_end);
  const selected = source.filter((_message, index) => !ranges.some(range => range.begin <= index && index < range.end));
  const projected = projectHistory(selected);
  const output: Value[] = Array.isArray(response.output) ? response.output : response.output?.items ?? [];
  const pending = (point.pending_calls ?? []).map((call: Value) => output.find(item => item.call_id === call.id)
    ?? { type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
  for (const call of point.general_pending_calls ?? []) {
    const item = output.find(item => item.call_id === call.call_id);
    if (!item) throw new HttpError(409, 'response_branch_tool_group_invalid');
    pending.push(item);
  }
  return cloneJson({ messages: projected.messages, legacy_pending_messages: projected.pending,
    legacy_history_instructions: source.filter(message => message.role === 'system' || message.role === 'developer'),
    legacy_branch_journal: source, journal_end: point.source_end, pending_client_calls: pending,
    pinned_snapshot: data.record.pinned, configuration_snapshot: point.configuration ?? null,
    discovery: point.discovery ?? response.discovery, legacy_branch_point: point });
}

export function legacyInstructions(record: Value, history: Value[], instructions?: string): string {
  let prefix = 'You are an agent running in moeSegFault Agents. Tools and skills below are pinned for this session.\n';
  prefix += record.configuration?.instructions ?? record.pinned.instructions;
  for (const skill of record.pinned.skills ?? []) prefix += `\n\n<skill name=${JSON.stringify(skill.name)} version=${JSON.stringify(skill.version)}>\n${skill.instructions}\n</skill>`;
  for (const message of history) prefix += `\n\nHistorical ${message.role} instruction:\n${typeof message.content === 'string' ? message.content : ''}`;
  if (instructions !== undefined) prefix += `\n\nUser-provided instructions for this response:\n${instructions}`;
  return prefix;
}

export function legacyWorkspaceBranch(response: Value, owner: string): Value | undefined {
  const point = response.legacy_branch_point;
  if (!point) return response.workspace_branch;
  if (point.native && !response.legacy_native_ready) throw new HttpError(409, 'legacy_branch_native_projection_pending');
  if (response.programmatic) throw new HttpError(409, 'program_live_continuation_required');
  if (point.workspace?.kind === 'unsealed') throw new HttpError(409, 'response_workspace_unsealed');
  if (point.workspace?.kind !== 'archive') return;
  const archive = point.workspace.archive;
  if (archive.account_id !== owner) throw new HttpError(409, 'invalid_workspace_branch_seed');
  return { owner_id: owner, source_session: point.source_session_id,
    manifest: { format_version: archive.format_version, object_key: archive.object_key, sha256: archive.sha256,
      generation: archive.generation, created_at_ms: response.created_at * 1000,
      stats: { archive_bytes: archive.archive_bytes, logical_bytes: archive.logical_bytes, entries: archive.entries, r2_write_operations: 0 } } };
}
