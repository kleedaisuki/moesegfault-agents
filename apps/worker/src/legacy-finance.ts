import type { Env } from './types.js';
import type { Value } from './provider.js';
import { endExecution, financialDatabase, finishRun, recordResource, type ResourceReservation } from './billing.js';
import { HttpError } from './util.js';

export interface LegacyTerminalFinance {
  original_run: Value;
  resource_hold_retained: boolean;
  resource_settled: boolean;
  model_reservations_pending: boolean;
  accounting_error: string | null;
}

async function settleResources(env: Env, data: Value, adoption: LegacyTerminalFinance): Promise<void> {
  const run = adoption.original_run, db = financialDatabase(env), owner = data.record.owner_id, session = data.record.id;
  const hold = await db.prepare('SELECT state,CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id=? AND idempotency_key=?').bind(run.id, owner, session, `run:${run.id}`).first<{state:string;amount:string}>();
  if (!hold) {
    if (run.admitted) throw new HttpError(409, 'legacy_terminal_reservation_missing');
    adoption.resource_hold_retained = false; adoption.resource_settled = true; return;
  }
  if (hold.state !== 'reserved') { adoption.resource_hold_retained = false; adoption.resource_settled = true; return; }
  adoption.resource_hold_retained = true;
  const resource: ResourceReservation = {id:run.id,owner,sessionId:session,runId:run.id,reservedMicrousd:hold.amount};
  if (!Number.isSafeInteger(run.ended_at_ms) || run.ended_at_ms < 0) { await endExecution(env, resource); return; }
  await db.prepare("UPDATE usage_reservations SET execution_finished_at=CAST(? AS INTEGER) WHERE id=? AND account_id=? AND session_id=? AND idempotency_key=? AND execution_finished_at IS NULL").bind(String(run.ended_at_ms), run.id, owner, session, `run:${run.id}`).run();
  const wall = await db.prepare("SELECT status FROM resource_observations WHERE run_id=? AND account_id=? AND session_id=? AND event_key='worker.wall'").bind(run.id, owner, session).first<{status:string}>();
  if (wall?.status !== 'observed') {
    const duration = run.worker_attached ? (run.worker_segment_started_at_ms == null ? run.ended_at_ms - run.started_at_ms : (run.worker_duration_ms ?? 0) + Math.max(0, run.ended_at_ms - run.worker_segment_started_at_ms)) : run.worker_duration_ms ?? 0;
    if (!Number.isSafeInteger(duration) || duration < 0) throw new HttpError(409, 'legacy_worker_duration_invalid');
    await recordResource(env, resource, 'worker.wall', 'worker', 'wall_ms', duration);
  }
  await finishRun(env, resource);
  adoption.resource_hold_retained = false; adoption.resource_settled = true;
}

export async function reconcileLegacyTerminalFinance(env: Env, data: Value, adoption: LegacyTerminalFinance): Promise<void> {
  if (!adoption.resource_settled) {
    try { await settleResources(env, data, adoption); adoption.accounting_error = null; }
    catch (error) { adoption.accounting_error = error instanceof HttpError ? error.code : 'resource_reconciliation_pending'; }
  }
  const prefix = `completion:${adoption.original_run.id}:`;
  adoption.model_reservations_pending = !!await financialDatabase(env).prepare("SELECT 1 FROM usage_reservations WHERE account_id=? AND session_id=? AND state='reserved' AND substr(idempotency_key,1,length(?))=? LIMIT 1").bind(data.record.owner_id, data.record.id, prefix, prefix).first();
  if (adoption.model_reservations_pending && !adoption.accounting_error) adoption.accounting_error = 'legacy_model_reconciliation_pending';
  else if (!adoption.model_reservations_pending && adoption.accounting_error === 'legacy_model_reconciliation_pending') adoption.accounting_error = null;
}
