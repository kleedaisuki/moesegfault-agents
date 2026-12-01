import type { Env } from '../types.js';
import { parseJson, stringifyJson, numberSource, cloneJson } from '../json.js';
import { HttpError, sha256hex } from '../util.js';
import { reserveStorageCharge, recordResource, finishRun, financialDatabase, type ResourceReservation } from '../billing.js';

export interface FileFundingKey { owner: string; store: string; file: string; generation: string }
export interface FileAllocation { resource: string; unit: string; quantity: bigint | number; calls: bigint | number }
export interface FileFunding extends ResourceReservation { quotedQuantity: string; quotedCalls: string }
interface FundingRow { id: string; pricing_json: string; amount_microusd: string; quantity: string; calls: string }
interface Tariff { resource: string; unit: string; microusd_numerator: number | string; quantity_denominator: number | string; price_version: string }
interface Pricing { version: string; tariffs: Tariff[] }
const MAX_AMOUNT = 9223372036854775807n, MAX_QUANTITY = 18446744073709551615n;
const ROW = 'SELECT id,pricing_json,CAST(amount_microusd AS TEXT) AS amount_microusd,quantity,CAST(calls AS TEXT) AS calls FROM file_search_funding';
function fail(code: string, status = 503): never { throw new HttpError(status, code); }
function integer(value: bigint | number, code = 'invalid_file_search_funding_quote'): bigint {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) return fail(code);
  const result = BigInt(value);
  if (result < 0n || result > MAX_QUANTITY) return fail(code);
  return result;
}
function tariffInteger(tariff: Tariff, key: 'microusd_numerator' | 'quantity_denominator'): bigint {
  const source = numberSource(tariff, key) ?? String(tariff[key]);
  if (!/^\d+$/.test(source)) return fail('invalid_resource_pricing');
  const value = BigInt(source);
  if (value < 1n || value > MAX_QUANTITY) return fail('invalid_resource_pricing');
  return value;
}
function pricing(encoded: string): Pricing {
  let value: Pricing;
  try { value = parseJson<Pricing>(encoded); } catch { return fail('invalid_resource_pricing'); }
  if (!value || typeof value.version !== 'string' || !value.version || !Array.isArray(value.tariffs) || !value.tariffs.length || Object.keys(value).some(key => !['version','tariffs'].includes(key))) return fail('invalid_resource_pricing');
  const seen = new Set<string>();
  for (const tariff of value.tariffs) {
    if (!tariff || typeof tariff !== 'object' || Object.keys(tariff).some(key => !['resource','unit','microusd_numerator','quantity_denominator','price_version'].includes(key)) || !['container','r2_storage','r2_operation','d1','worker','durable_object'].includes(tariff.resource) || !tariff.unit || tariff.price_version !== value.version) return fail('invalid_resource_pricing');
    const key = stringifyJson([tariff.resource, tariff.unit]);
    if (seen.has(key) || quote(tariff, 1n) > MAX_AMOUNT) return fail('invalid_resource_pricing');
    seen.add(key);
  }
  return value;
}
function findTariff(plan: Pricing, resource: string, unit: string): Tariff {
  const tariff = plan.tariffs.find(tariff => tariff.resource === resource && tariff.unit === unit);
  if (!tariff) return fail('resource_tariff_missing');
  return tariff;
}
function quote(tariff: Tariff, quantity: bigint): bigint {
  const numerator = tariffInteger(tariff, 'microusd_numerator'), denominator = tariffInteger(tariff, 'quantity_denominator');
  return (quantity * numerator + denominator - 1n) / denominator;
}
export function fileIOBudget(env: Env): bigint {
  const value = env.RUN_RESOURCE_RESERVATION_MICROUSD;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return fail('invalid_resource_reservation');
  const amount = BigInt(value);
  if (amount < 1n || amount > MAX_AMOUNT) return fail('invalid_resource_reservation');
  return amount;
}
async function identity(key: FileFundingKey, operation: string): Promise<string> {
  return `file-ingest:${key.generation}:${await sha256hex(stringifyJson([key.owner,key.store,key.file,key.generation,operation]))}`;
}
function reservation(row: FundingRow, owner: string): FileFunding {
  return { id:row.id, owner, sessionId:null, runId:row.id, reservedMicrousd:row.amount_microusd, resourcePricingJson:row.pricing_json, quotedQuantity:row.quantity, quotedCalls:row.calls };
}
async function pause(env: Env, key: FileFundingKey, lease: string | undefined, required: bigint): Promise<void> {
  if (required > MAX_AMOUNT) return fail('invalid_file_search_funding_quote');
  const message = stringifyJson({ code:'server_error',message:'file_search_budget_required: add resource credit and explicitly retry this membership; submitted effects are not purchased again' });
  await env.DB.prepare("UPDATE vector_store_files SET funding_blocked=1,funding_required_microusd=CAST(?6 AS INTEGER),last_error_json=?7,lease_id=NULL,lease_until=0 WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND status='in_progress' AND (?5 IS NULL AND lease_until<=CAST(?8 AS INTEGER) OR lease_id=?5)").bind(key.owner,key.store,key.file,key.generation,lease ?? null,required.toString(),message,String(Date.now())).run();
}

export async function fundFileOperation(env: Env, key: FileFundingKey, operation: string, allocation?: FileAllocation, leaseId?: string, resumeOverhead: bigint | number = 0n): Promise<FileFunding> {
  env = { ...env, DB: financialDatabase(env) };
  const id = await identity(key, operation), quantity = allocation ? integer(allocation.quantity) : 0n, calls = allocation ? integer(allocation.calls) : 0n;
  if (calls > MAX_AMOUNT) return fail('invalid_file_search_funding_quote');
  let saved = await env.DB.prepare(`${ROW} WHERE id=? AND account_id=?`).bind(id,key.owner).first<FundingRow>();
  if (!saved) {
    const plan = cloneJson(pricing(env.RESOURCE_PRICING_JSON));
    if (allocation) plan.tariffs = [findTariff(plan,allocation.resource,allocation.unit)];
    else if (operation.startsWith('stage:')) plan.tariffs = plan.tariffs.filter(tariff => tariff.resource === 'd1');
    const amount = allocation ? quote(findTariff(plan,allocation.resource,allocation.unit),quantity) * calls : fileIOBudget(env);
    if (amount < 1n || amount > MAX_AMOUNT) return fail('invalid_file_search_funding_quote');
    await env.DB.prepare("INSERT INTO file_search_funding(id,account_id,vector_store_id,file_id,generation,operation,quantity,calls,pricing_json,amount_microusd,created_at_ms) SELECT ?1,?2,?3,?4,?5,?6,?7,CAST(?8 AS INTEGER),?9,CAST(?10 AS INTEGER),CAST(?11 AS INTEGER) WHERE EXISTS(SELECT 1 FROM vector_store_files vf JOIN space_files sf ON sf.id=vf.file_id AND sf.account_id=vf.account_id JOIN vector_stores vs ON vs.id=vf.vector_store_id AND vs.account_id=vf.account_id WHERE vf.account_id=?2 AND vf.vector_store_id=?3 AND vf.file_id=?4 AND vf.generation=?5 AND vf.status='in_progress' AND vf.removed_at IS NULL AND vf.funding_blocked=0 AND (?12 IS NULL OR (vf.lease_id=?12 AND vf.lease_until>CAST(?11 AS INTEGER))) AND sf.status='processed' AND sf.sha256=vf.file_sha256 AND vs.status='completed') ON CONFLICT(id) DO NOTHING").bind(id,key.owner,key.store,key.file,key.generation,operation,quantity.toString(),calls.toString(),stringifyJson(plan),amount.toString(),String(Date.now()),leaseId ?? null).run();
    saved = await env.DB.prepare(`${ROW} WHERE id=? AND account_id=?`).bind(id,key.owner).first<FundingRow>();
  }
  if (!saved) return fail('file_search_funding_lease_lost',409);
  if (saved.quantity !== quantity.toString() || saved.calls !== calls.toString()) return fail('file_search_funding_conflict',409);
  const valid = await env.DB.prepare("SELECT vf.file_id FROM vector_store_files vf JOIN space_files sf ON sf.id=vf.file_id AND sf.account_id=vf.account_id JOIN vector_stores vs ON vs.id=vf.vector_store_id AND vs.account_id=vf.account_id WHERE vf.account_id=?1 AND vf.vector_store_id=?2 AND vf.file_id=?3 AND vf.generation=?4 AND vf.status='in_progress' AND vf.removed_at IS NULL AND vf.funding_blocked=0 AND (?5 IS NULL OR (vf.lease_id=?5 AND vf.lease_until>CAST(?6 AS INTEGER))) AND sf.status='processed' AND sf.sha256=vf.file_sha256 AND vs.status='completed' AND (vs.expires_after_days IS NULL OR vs.last_active_at+vs.expires_after_days*86400000>CAST(?6 AS INTEGER))").bind(key.owner,key.store,key.file,key.generation,leaseId ?? null,String(Date.now())).first();
  if (!valid) return fail('file_search_funding_lease_lost',409);
  const hash = await sha256hex(`[${stringifyJson(saved.id)},${stringifyJson(saved.pricing_json)},${stringifyJson(saved.quantity)},${saved.calls},${saved.amount_microusd}]`);
  try { await reserveStorageCharge(env,key.owner,saved.id,hash,saved.amount_microusd); }
  catch (error) {
    if (/\bbudget_exceeded\b/.test(String(error))) {
      await pause(env,key,leaseId,BigInt(saved.amount_microusd) + integer(resumeOverhead));
      return fail('file_search_budget_required',402);
    }
    throw error;
  }
  return reservation(saved,key.owner);
}

export async function settleFileUpsert(env: Env, key: FileFundingKey, fundingId: string, allocation: Pick<FileAllocation,'resource' | 'unit'>, quantity: bigint | number): Promise<void> {
  env = { ...env, DB: financialDatabase(env) };
  const saved = await env.DB.prepare(`${ROW} WHERE id=? AND account_id=? AND vector_store_id=? AND file_id=? AND generation=?`).bind(fundingId,key.owner,key.store,key.file,key.generation).first<FundingRow>();
  if (saved) {
    const run = reservation(saved,key.owner);
    await recordResource(env,run,'provider',allocation.resource,allocation.unit,quantity);
    await finishRun(env,run);
    return;
  }
  const id = `file-ingest:${key.generation}`;
  await recordResource(env,{id,owner:key.owner,sessionId:null,runId:id,reservedMicrousd:'0',resourcePricingJson:env.RESOURCE_PRICING_JSON},fundingId,allocation.resource,allocation.unit,quantity);
}

export async function settleFileFunding(env: Env): Promise<void> {
  env = { ...env, DB: financialDatabase(env) };
  const rows = await env.DB.prepare("SELECT f.id,f.account_id AS owner,f.pricing_json,CAST(f.amount_microusd AS TEXT) AS amount_microusd,f.quantity,CAST(f.calls AS TEXT) AS calls FROM file_search_funding f JOIN usage_reservations r ON r.id=f.id AND r.account_id=f.account_id WHERE r.state='reserved' AND NOT EXISTS(SELECT 1 FROM resource_observations o WHERE o.run_id=f.id AND o.status='pending') AND (EXISTS(SELECT 1 FROM resource_observations o WHERE o.run_id=f.id) OR (f.operation LIKE 'turn:%' AND f.created_at_ms<CAST(?1 AS INTEGER)) OR NOT EXISTS(SELECT 1 FROM vector_store_files vf WHERE vf.account_id=f.account_id AND vf.vector_store_id=f.vector_store_id AND vf.file_id=f.file_id AND vf.generation=f.generation AND vf.status='in_progress' AND vf.removed_at IS NULL)) LIMIT 32").bind(String(Math.max(0,Date.now()-120000))).all<FundingRow & {owner:string}>();
  for (const saved of rows.results) {
    const observed = await env.DB.prepare('SELECT event_key FROM resource_observations WHERE run_id=? LIMIT 1').bind(saved.id).first();
    if (observed) {
      await env.DB.prepare("UPDATE usage_reservations SET state='settled',settled_microusd=(SELECT COALESCE(SUM(amount_microusd),0) FROM usage_ledger WHERE reservation_id=?1),updated_at=CAST(?3 AS INTEGER) WHERE id=?1 AND account_id=?2 AND state='reserved' AND EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1) AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1 AND status='pending')").bind(saved.id,saved.owner,String(Date.now())).run().catch(error => console.error(stringifyJson({event:'file_search.funding_settlement_deferred',funding_id:saved.id,error:String(error)})));
      continue;
    }
    await env.DB.prepare("UPDATE usage_reservations SET state='released',updated_at=CAST(?3 AS INTEGER) WHERE id=?1 AND account_id=?2 AND state='reserved' AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1) AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?1)").bind(saved.id,saved.owner,String(Date.now())).run();
  }
}
