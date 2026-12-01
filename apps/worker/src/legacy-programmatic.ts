import { isLegacyRun } from './legacy-session.js';
import { HttpError } from './util.js';
import type { Value } from './provider.js';

function activePause(data: Value, responseId: string): Value | undefined {
  const run = data?.run, response = run?.response, pause = response?.programmatic;
  if (!isLegacyRun(run) || !pause || response.id !== responseId || response.status !== 'completed') return;
  if (pause.run !== run.id || pause.response !== responseId || typeof pause.operation !== 'string') {
    throw new HttpError(409, 'program_operation_corrupt');
  }
  return response;
}

export function cancelLegacyProgrammaticPause(data: Value, response: Value): boolean {
  if (!response.programmatic || response.status !== 'completed') return false;
  if (response.request.store === false) throw new HttpError(404, 'not_found', 'Response not retained');
  if (!response.request.background) throw new HttpError(400, 'response_not_background', 'Only background responses can be cancelled');
  const active = activePause(data, response.id);
  if (!active) return true;
  // The published handoff is immutable; cancellation belongs to the active Run.
  active.cancel_requested = true;
  return true;
}

export function requireLegacyProgrammaticContinuation(data: Value, response: Value): void {
  if (!response.programmatic) return;
  const active = activePause(data, response.id);
  if (!active || active.cancel_requested || data.record.status === 'closed' || response.deleted || response.cancel_requested) {
    throw new HttpError(409, 'program_not_active');
  }
}
