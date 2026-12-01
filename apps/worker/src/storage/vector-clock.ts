import type { Env } from '../types.js';
import { parseJson, stringifyJson, numberSource } from '../json.js';
import { HttpError, sha256hex } from '../util.js';
import { requireResource, recordResource, finishRun, reserveStorageCharge, type ResourceReservation } from '../billing.js';

const UNIT = 'allocated_vector_dimension_ms';
const MAX_INTEGER = 9223372036854775807n;
const MAX_UNSIGNED = 18446744073709551615n;
interface Pricing { version: string; tariffs: Record<string, unknown>[] }
interface Rate { numerator: bigint; denominator: bigint; quantum: bigint }
interface Clock {
  id: string;
  account_id: string;
  dimensions: string;
  pricing_json: string;
  billed_through_ms: string;
  carry_dimension_ms: string;
  removed_at_ms: string | null;
  pending_json: string | null;
}
interface Tick { from_ms: bigint; to_ms: bigint; quantity: bigint; carry: bigint; next_due_ms: bigint; finalized: boolean }
function failure(code: string): never { throw new HttpError(503, code); }
function positive(value: number, code: string): bigint {
  if (!Number.isSafeInteger(value) || value <= 0) return failure(code);
  return BigInt(value);
}
function unsigned(value: Record<string, unknown>, field: string): bigint {
  const raw = numberSource(value, field) ?? String(value[field]);
  if (!/^\d+$/.test(raw)) return failure('invalid_vector_storage_tariff');
  const result = BigInt(raw);
  if (result < 1n || result > MAX_UNSIGNED) return failure('invalid_vector_storage_tariff');
  return result;
}
function rate(pricing: Pricing): Rate {
  if (typeof pricing.version !== 'string' || !pricing.version || !Array.isArray(pricing.tariffs) || !pricing.tariffs.length || Object.keys(pricing).some(key => !['version', 'tariffs'].includes(key))) return failure('invalid_resource_pricing');
  const seen = new Set<string>();
  for (const entry of pricing.tariffs) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['resource', 'unit', 'microusd_numerator', 'quantity_denominator', 'price_version'].includes(key)) || !['container', 'r2_storage', 'r2_operation', 'd1', 'worker', 'durable_object'].includes(String(entry.resource)) || typeof entry.unit !== 'string' || !entry.unit || entry.price_version !== pricing.version) return failure('invalid_resource_pricing');
    const identity = stringifyJson([entry.resource, entry.unit]);
    if (seen.has(identity) || ceil(unsigned(entry, 'microusd_numerator'), unsigned(entry, 'quantity_denominator')) > MAX_INTEGER) return failure('invalid_resource_pricing');
    seen.add(identity);
  }
  const tariff = pricing.tariffs.find(value => value.resource === 'worker' && value.unit === UNIT);
  if (!tariff) return failure('resource_tariff_missing');
  const numerator = unsigned(tariff, 'microusd_numerator'), denominator = unsigned(tariff, 'quantity_denominator');
  let left = numerator, right = denominator;
  while (right) [left, right] = [right, left % right];
  const quantum = denominator / left;
  if (quantum > MAX_INTEGER) return failure('invalid_vector_storage_tariff');
  return { numerator, denominator, quantum };
}
function ceil(value: bigint, denominator: bigint): bigint { return (value + denominator - 1n) / denominator; }
async function identity(owner: string, store: string, file: string, generation: string): Promise<string> {
  return `vclock_${await sha256hex(stringifyJson([owner, store, file, generation]))}`;
}
function planTick(dimensions: bigint, from: bigint, requested: bigint, carry: bigint, removed: bigint | null, quantum: bigint): Tick {
  if (dimensions < 1n || quantum < 1n || carry < 0n || carry >= quantum) return failure('invalid_vector_storage_clock');
  const until = removed !== null && removed < requested ? removed : requested;
  const target = until > from ? until : from;
  const maximum = (MAX_INTEGER - carry) / dimensions;
  const duration = target - from < maximum ? target - from : maximum;
  if (!duration && target > from) return failure('vector_storage_quantity_too_large');
  const to = from + duration, total = carry + duration * dimensions, finalized = removed !== null && to >= removed;
  const quantity = finalized ? total : total - total % quantum, remainder = total - quantity;
  const due = to + ceil(quantum - remainder, dimensions);
  return { from_ms: from, to_ms: to, quantity, carry: remainder, next_due_ms: finalized || to < target ? 0n : due > MAX_UNSIGNED ? MAX_UNSIGNED : due, finalized };
}
function encodeTick(tick: Tick): string {
  return `{"from_ms":${tick.from_ms},"to_ms":${tick.to_ms},"quantity":${tick.quantity},"carry":${tick.carry},"next_due_ms":${tick.next_due_ms},"finalized":${tick.finalized}}`;
}
function decodeTick(encoded: string): Tick {
  const value = parseJson<Record<string, unknown>>(encoded);
  const integer = (key: string): bigint => {
    const raw = numberSource(value, key) ?? String(value[key]);
    if (!/^\d+$/.test(raw)) return failure('invalid_vector_storage_clock');
    return BigInt(raw);
  };
  if (typeof value.finalized !== 'boolean') return failure('invalid_vector_storage_clock');
  return { from_ms: integer('from_ms'), to_ms: integer('to_ms'), quantity: integer('quantity'), carry: integer('carry'), next_due_ms: integer('next_due_ms'), finalized: value.finalized };
}
async function observedWrite(env: Env, run: ResourceReservation | undefined, event: string, query: D1PreparedStatement): Promise<D1Result> {
  if (run) { await requireResource(env, run, `${event}.read`, 'd1', 'rows_read'); await requireResource(env, run, `${event}.write`, 'd1', 'rows_written'); }
  const result = await query.run();
  if (run) { await recordResource(env, run, `${event}.read`, 'd1', 'rows_read', result.meta.rows_read ?? 0); await recordResource(env, run, `${event}.write`, 'd1', 'rows_written', result.meta.rows_written ?? 0); }
  return result;
}

export async function allocateVectorClock(env: Env, owner: string, store: string, file: string, generation: string, chunks: number, dimensionsPerVector: number, leaseId: string, run?: ResourceReservation): Promise<void> {
  const dimensions = positive(chunks, 'invalid_vector_storage_dimensions') * positive(dimensionsPerVector, 'invalid_vector_storage_dimensions');
  if (dimensions > MAX_INTEGER) return failure('invalid_vector_storage_dimensions');
  const pricing = parseJson<Pricing>(env.RESOURCE_PRICING_JSON), tariff = rate(pricing), now = BigInt(Date.now());
  const clock = await identity(owner, store, file, generation);
  await observedWrite(env, run, `vector.clock.allocate:${generation}`, env.DB.prepare("INSERT INTO file_search_storage_clocks(id,account_id,vector_store_id,file_id,generation,dimensions,pricing_json,created_at_ms,billed_through_ms,next_due_ms) SELECT ?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),?7,CAST(?8 AS INTEGER),CAST(?8 AS INTEGER),CAST(?9 AS INTEGER) WHERE EXISTS(SELECT 1 FROM vector_store_files vf WHERE vf.account_id=?2 AND vf.vector_store_id=?3 AND vf.file_id=?4 AND vf.generation=?5 AND vf.lease_id=?10 AND vf.status='in_progress' AND vf.source_staged=1 AND vf.lease_until>CAST(?8 AS INTEGER)) ON CONFLICT(id) DO NOTHING").bind(clock, owner, store, file, generation, dimensions.toString(), stringifyJson(pricing), now.toString(), (now + ceil(tariff.quantum, dimensions)).toString(), leaseId));
}

export async function closeVectorClock(env: Env, owner: string, store: string, file: string, generation: string, run?: ResourceReservation): Promise<void> {
  const clock = await identity(owner, store, file, generation);
  await observedWrite(env, run, `vector.clock.close:${generation}`, env.DB.prepare('UPDATE file_search_storage_clocks SET removed_at_ms=MAX(billed_through_ms,CAST(?3 AS INTEGER)),next_due_ms=0 WHERE id=?1 AND account_id=?2 AND removed_at_ms IS NULL AND NOT EXISTS(SELECT 1 FROM file_search_chunks c WHERE c.account_id=?2 AND c.vector_store_id=?4 AND c.file_id=?5 AND c.generation=?6)').bind(clock, owner, String(Date.now()), store, file, generation));
}

export async function requirePaidVectorStore(env: Env, owner: string, store: string): Promise<void> {
  const debt = await env.DB.prepare('SELECT id FROM file_search_storage_clocks WHERE account_id=? AND vector_store_id=? AND debt=1 LIMIT 1').bind(owner, store).first();
  if (debt) throw new HttpError(402, 'file_search_storage_payment_pending');
}

async function charge(env: Env, clock: Clock, tick: Tick, pricing: Pricing): Promise<void> {
  const tariff = rate(pricing), amount = ceil(tick.quantity * tariff.numerator, tariff.denominator);
  if (amount > MAX_INTEGER) return failure('invalid_vector_storage_charge');
  const hash = await sha256hex(`[${stringifyJson(clock.id)},${encodeTick(tick)},${stringifyJson(pricing.version)}]`), id = `vector-storage:${hash}`;
  const run = await reserveStorageCharge(env, clock.account_id, id, hash, amount.toString());
  run.resourcePricingJson = clock.pricing_json;
  await recordResource(env, run, 'capacity', 'worker', UNIT, tick.quantity);
  await finishRun(env, run);
}
async function reconcileClaimed(env: Env, clock: Clock, lease: string): Promise<void> {
  const pricing = parseJson<Pricing>(clock.pricing_json), tariff = rate(pricing);
  const tick = clock.pending_json ? decodeTick(clock.pending_json) : planTick(BigInt(clock.dimensions), BigInt(clock.billed_through_ms), BigInt(Date.now()), BigInt(clock.carry_dimension_ms), clock.removed_at_ms === null ? null : BigInt(clock.removed_at_ms), tariff.quantum);
  const encoded = encodeTick(tick);
  const pending = await env.DB.prepare('UPDATE file_search_storage_clocks SET pending_json=? WHERE id=? AND lease_id=? AND (pending_json IS NULL OR pending_json=?) RETURNING id').bind(encoded, clock.id, lease, encoded).first();
  if (!pending) return failure('vector_storage_lease_lost');
  if (tick.quantity) await charge(env, clock, tick, pricing);
  await env.DB.prepare('UPDATE file_search_storage_clocks SET billed_through_ms=CAST(?4 AS INTEGER),carry_dimension_ms=?5,finalized=?6,next_due_ms=CASE WHEN removed_at_ms IS NOT NULL AND ?6=0 THEN 0 ELSE CAST(?7 AS INTEGER) END,pending_json=NULL,debt=0,lease_id=NULL,lease_until=0 WHERE id=?1 AND lease_id=?2 AND pending_json=?3').bind(clock.id, lease, encoded, tick.to_ms.toString(), tick.carry.toString(), tick.finalized ? 1 : 0, tick.next_due_ms.toString()).run();
}
async function reconcile(env: Env, id: string): Promise<void> {
  const lease = crypto.randomUUID().replaceAll('-', ''), now = Date.now();
  const clock = await env.DB.prepare('UPDATE file_search_storage_clocks SET lease_id=?2,lease_until=CAST(?3 AS INTEGER) WHERE id=?1 AND finalized=0 AND lease_until<=CAST(?4 AS INTEGER) RETURNING id,account_id,CAST(dimensions AS TEXT) AS dimensions,pricing_json,CAST(billed_through_ms AS TEXT) AS billed_through_ms,carry_dimension_ms,CAST(removed_at_ms AS TEXT) AS removed_at_ms,pending_json').bind(id, lease, String(now + 120000), String(now)).first<Clock>();
  if (!clock) return;
  try { await reconcileClaimed(env, clock, lease); }
  catch (error) {
    await env.DB.prepare('UPDATE file_search_storage_clocks SET debt=1,lease_id=NULL,lease_until=0,next_due_ms=CAST(?3 AS INTEGER) WHERE id=?1 AND lease_id=?2 AND finalized=0').bind(id, lease, String(Date.now() + 300000)).run();
    throw error;
  }
}

export async function reconcileVectorClocks(env: Env): Promise<void> {
  const clocks = await env.DB.prepare('SELECT id FROM file_search_storage_clocks WHERE finalized=0 AND next_due_ms<=CAST(?1 AS INTEGER) AND lease_until<=CAST(?1 AS INTEGER) ORDER BY next_due_ms,id LIMIT 32').bind(String(Date.now())).all<{id:string}>();
  for (const clock of clocks.results) {
    try { await reconcile(env, clock.id); }
    catch (error) { console.error(stringifyJson({ event: 'file_search.storage_pending', clock_id: clock.id, error: String(error) })); }
  }
}
