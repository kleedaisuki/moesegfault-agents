import type { Env } from "./types.js";
import { HttpError, seconds, sha256hex } from "./util.js";
import { parseJson, stringifyJson, cloneJson, numberSource } from "./json.js";

const rawDatabases = new WeakMap<object, D1Database>();
function database(env: Pick<Env, "DB">): D1Database {
  let value = env.DB;
  while (rawDatabases.has(value)) value = rawDatabases.get(value)!;
  return value;
}

export interface ModelBillingConfig {
  provider: string;
  model: string;
  max_output_tokens: number;
  context_window: number;
  credential_id?: string;
  protocol?: string;
}
export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  cache_write_tokens?: number;
  cost?: number | string;
  reported?: boolean;
}
interface ModelPrice {
  input_microusd_per_million: number;
  cached_input_microusd_per_million: number;
  output_microusd_per_million: number;
  revision: string;
  schedule?: string;
}
interface Subscription {
  id: string;
  product_id: string;
  status: string;
  current_period_start: number;
  current_period_end: number;
  entitlements: string[];
}
export type Tier = "free" | "go" | "plus" | "pro";
export interface ResourceReservation {
  id: string;
  owner: string;
  sessionId: string | null;
  runId: string;
  reservedMicrousd: string;
  resourcePricingJson?: string;
}
export interface RunReservation extends ResourceReservation {
  completionId: string;
  completionEvent: string;
  model: ModelBillingConfig;
  inputTokensUpperBound: number;
  price: ModelPrice | null;
}
interface ReservationRow {
  id: string;
  session_id: string | null;
  account_id: string;
  request_hash: string;
  reserved_microusd: string;
  settled_microusd: string | null;
  state: string;
  execution_finished_at: number | null;
}
const maxMoney = 9223372036854775807n;
const tierOrder: Tier[] = ["free", "go", "plus", "pro"];
const allowance: Record<Tier, number> = {
  free: 1000000,
  go: 8000000,
  plus: 18000000,
  pro: 180000000,
};
export const tierLimits: Record<
  Tier,
  {
    agent_configs: number;
    concurrent_sessions: number;
    concurrent_runs: number;
  }
> = {
  free: { agent_configs: 2, concurrent_sessions: 2, concurrent_runs: 1 },
  go: { agent_configs: 10, concurrent_sessions: 5, concurrent_runs: 2 },
  plus: { agent_configs: 30, concurrent_sessions: 15, concurrent_runs: 5 },
  pro: { agent_configs: 200, concurrent_sessions: 100, concurrent_runs: 20 },
};
function fail(code: string, status = 500): never {
  throw new HttpError(status, code);
}
function amount(value: bigint): string {
  if (value < 0n || value > maxMoney) fail("price_overflow");
  return value.toString();
}
function integer(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) fail("invalid_provider_usage");
  return BigInt(value);
}
function ceil(n: bigint, d = 1000000n): bigint {
  return (n + d - 1n) / d;
}
function unsignedField(container: object, key: string): bigint {
  const value = (container as Record<string, unknown>)[key],
    source = numberSource(container, key) ?? String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) fail("invalid_resource_tariff");
  let result = BigInt(match[1]! + (match[2] || ""));
  if (result === 0n) return 0n;
  const shift = Number(match[3] || 0) - (match[2]?.length || 0);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > source.length + 20)
    fail("invalid_resource_tariff");
  if (shift >= 0) result *= 10n ** BigInt(shift);
  else {
    const denominator = 10n ** BigInt(-shift);
    if (result % denominator !== 0n) fail("invalid_resource_tariff");
    result /= denominator;
  }
  if (result > 18446744073709551615n) fail("invalid_resource_tariff");
  return result;
}

export function usdToMicrousd(value: string): string {
  const match = /^(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) fail("invalid_provider_cost");
  const exponent = Number(match[3] || 0) - (match[2]?.length || 0) + 6;
  if (!Number.isSafeInteger(exponent) || exponent > 19) fail("price_overflow");
  const coefficient = BigInt(match[1]! + (match[2] || ""));
  if (coefficient === 0n) return "0";
  if (-exponent > coefficient.toString().length) return "1";
  return amount(
    exponent >= 0
      ? coefficient * 10n ** BigInt(exponent)
      : ceil(coefficient, 10n ** BigInt(-exponent)),
  );
}
function subscriptionTier(s: Subscription): Tier {
  return (
    [...tierOrder]
      .reverse()
      .find((t) => s.entitlements.includes(`agents.tier.${t}`)) || "free"
  );
}
export async function subscriptions(
  env: Env,
  owner: string,
): Promise<Subscription[]> {
  const row = await database(env)
    .prepare(
      "SELECT subscription_json FROM subscription_snapshots WHERE account_id=? AND product_id='agents'",
    )
    .bind(owner)
    .first<{ subscription_json: string }>();
  return row ? (parseJson<any>(row.subscription_json) as Subscription[]) : [];
}
export async function accountEntitlement(
  env: Env,
  owner: string,
  at = seconds(),
): Promise<{
  tier: Tier;
  limits: (typeof tierLimits)[Tier];
  subscription?: Subscription;
}> {
  const eligible = (await subscriptions(env, owner)).filter(
    (s) =>
      s.product_id === "agents" &&
      s.status === "active" &&
      s.current_period_start <= at &&
      at < s.current_period_end &&
      subscriptionTier(s) !== "free",
  );
  eligible.sort(
    (a, b) =>
      tierOrder.indexOf(subscriptionTier(b)) -
        tierOrder.indexOf(subscriptionTier(a)) ||
      b.current_period_start - a.current_period_start ||
      b.current_period_end - a.current_period_end ||
      b.id.localeCompare(a.id),
  );
  const subscription = eligible[0],
    tier = subscription ? subscriptionTier(subscription) : "free";
  return { tier, limits: tierLimits[tier], subscription };
}

const GRANT = `INSERT INTO allowance_grants(account_id,period_start,period_end,source,ceiling_microusd,credited_microusd,created_at,subsidy_limit_microusd)
SELECT ?1,CAST(?2 AS INTEGER),CAST(?3 AS INTEGER),?4,CAST(?5 AS INTEGER),
CASE WHEN EXISTS(SELECT 1 FROM allowance_windows WHERE account_id=?1 AND period_start=CAST(?2 AS INTEGER))
THEN (CAST(?5 AS INTEGER)-(SELECT ceiling_microusd FROM allowance_windows WHERE account_id=?1 AND period_start=CAST(?2 AS INTEGER)))
 * (CAST(?3 AS INTEGER)-CAST(?6 AS INTEGER))/(CAST(?3 AS INTEGER)-COALESCE((SELECT paid_start FROM allowance_replacements WHERE account_id=?1 AND window_start=CAST(?2 AS INTEGER)),CAST(?2 AS INTEGER)))
ELSE CASE WHEN ?8 IS NULL THEN CAST(?5 AS INTEGER) ELSE MAX(0,CAST(?5 AS INTEGER)-COALESCE((SELECT SUM(credited_microusd) FROM allowance_grants
 WHERE account_id=?1 AND subsidy_limit_microusd IS NOT NULL AND period_start<CAST(?3 AS INTEGER) AND period_end>CAST(?2 AS INTEGER)),0)) END END,CAST(?6 AS INTEGER),CAST(?8 AS INTEGER)
WHERE NOT EXISTS(SELECT 1 FROM allowance_windows WHERE account_id=?1 AND period_start=CAST(?2 AS INTEGER) AND ceiling_microusd>=CAST(?5 AS INTEGER))
AND COALESCE((SELECT MAX(period_start) FROM allowance_windows WHERE account_id=?1),-1)=CAST(?7 AS INTEGER)`;

const REPLACE = `INSERT INTO allowance_replacements(account_id,window_start,previous_end,previous_source,previous_ceiling_microusd,previous_credited_microusd,paid_start,paid_end,paid_source,verified_ceiling_microusd,target_microusd,delta_microusd,created_at)
SELECT account_id,period_start,period_end,source,ceiling_microusd,credited_microusd,CAST(?3 AS INTEGER),CAST(?4 AS INTEGER),?5,CAST(?6 AS INTEGER),
CAST(?6 AS INTEGER),CAST(?6 AS INTEGER)-credited_microusd,CAST(?7 AS INTEGER)
FROM allowance_windows WHERE account_id=?1 AND period_start=CAST(?2 AS INTEGER) AND source='free'
AND period_start=(SELECT MAX(period_start) FROM allowance_windows WHERE account_id=?1)
AND CAST(?3 AS INTEGER)<period_end
AND ceiling_microusd<=CAST(?6 AS INTEGER)
AND NOT EXISTS(SELECT 1 FROM allowance_replacements WHERE account_id=?1 AND window_start=CAST(?2 AS INTEGER))`;

const USAGE_SUMMARY_SQL = `
SELECT json_object(
  'wallet', json_object(
    'budget_microusd', CAST(COALESCE(wallet.budget_microusd, 0) AS TEXT),
    'spent_microusd', CAST(COALESCE(wallet.spent_microusd, 0) AS TEXT),
    'reserved_microusd', CAST(COALESCE(wallet.reserved_microusd, 0) AS TEXT),
    'available_microusd', CAST(COALESCE(wallet.budget_microusd - wallet.spent_microusd - wallet.reserved_microusd, 0) AS TEXT)
  ),
  'by_resource', json((
    SELECT json_group_array(json_object('resource', resource, 'cost_microusd', CAST(cost_microusd AS TEXT)))
    FROM (
      SELECT ledger.resource, SUM(ledger.amount_microusd) AS cost_microusd
      FROM usage_ledger AS ledger
      JOIN usage_reservations AS reservation ON reservation.id = ledger.reservation_id
      WHERE reservation.account_id = tenant.account_id
      GROUP BY ledger.resource
      ORDER BY ledger.resource
    )
  ))
) AS payload
FROM (SELECT ? AS account_id) AS tenant
LEFT JOIN usage_accounts AS wallet ON wallet.account_id = tenant.account_id
`;

export async function ensureAllowance(env: Env, owner: string): Promise<void> {
  const at = seconds(),
    { tier, subscription } = await accountEntitlement(env, owner, at);
  await database(env)
    .prepare(
      "INSERT OR IGNORE INTO usage_accounts(account_id,updated_at) VALUES(?,?)",
    )
    .bind(owner, at)
    .run();
  const current = await database(env)
    .prepare(
      "SELECT period_start,period_end,source,ceiling_microusd FROM allowance_windows WHERE account_id=? ORDER BY period_start DESC LIMIT 1",
    )
    .bind(owner)
    .first<{
      period_start: number;
      period_end: number;
      source: string;
      ceiling_microusd: number;
    }>();
  const date = new Date(at * 1000),
    month = 30 * 86400;
  let start = subscription
    ? subscription.current_period_start +
      Math.floor((at - subscription.current_period_start) / month) * month
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  let end = subscription
    ? Math.min(start + month, subscription.current_period_end)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
  let source = subscription ? `billing:${subscription.id}` : "free";
  if (current) {
    const retireLegacy =
      !!subscription &&
      current.source === "free" &&
      current.ceiling_microusd > allowance[tier];
    if (
      subscription &&
      current.source === "free" &&
      start < current.period_end &&
      !retireLegacy
    ) {
      await database(env)
        .prepare(REPLACE)
        .bind(
          owner,
          String(current.period_start),
          String(start),
          String(end),
          source,
          String(allowance[tier]),
          String(at),
        )
        .run();
      return;
    }
    if (retireLegacy) start = Math.max(start, current.period_start + 1);
    else if (
      at < current.period_end &&
      (subscription || current.source === "free")
    ) {
      start = current.period_start;
      end = current.period_end;
      source = current.source;
    } else if (!subscription && at < current.period_end)
      start = Math.max(at, current.period_start + 1);
    else if (start < current.period_end) start = current.period_end;
  }
  if (start > at || end <= at || end <= start) fail("invalid_allowance_period");
  const subsidy =
    tier === "free"
      ? env.FREE_GRANT_BUDGET_MICROUSD_PER_DAY || "100000000"
      : null;
  if (subsidy !== null && !/^\d+$/.test(subsidy))
    fail("invalid_trial_capacity");
  await database(env)
    .prepare(GRANT)
    .bind(
      owner,
      String(start),
      String(end),
      source,
      String(allowance[tier]),
      String(at),
      String(current?.period_start ?? -1),
      subsidy,
    )
    .run();
}

export async function readUsageSummary(
  env: Env,
  owner: string,
): Promise<Record<string, unknown>> {
  const row = await database(env)
    .prepare(USAGE_SUMMARY_SQL)
    .bind(owner)
    .first<{ payload: string }>();
  if (!row) fail("usage_summary_unavailable");
  return parseJson<any>(row.payload) as Record<string, unknown>;
}

export function modelPrice(
  env: Env,
  model: ModelBillingConfig,
  at = seconds(),
): ModelPrice | null {
  if (model.provider === "byok") return null;
  const key = `${model.provider}/${model.model}`;
  const registry = parseJson<any>(env.MODEL_PRICING_JSON || "{}") as Record<
    string,
    ModelPrice
  >;
  const configured = registry[key];
  if (!configured) fail("model_price_unconfigured");
  const price = cloneJson(configured);
  const input = unsignedField(price, "input_microusd_per_million");
  const cached = unsignedField(price, "cached_input_microusd_per_million");
  unsignedField(price, "output_microusd_per_million");
  if (!price.revision || cached > input) fail("invalid_model_price");
  if (!price.schedule) return price;
  const pro = price.schedule === "deepseek_pro_2026_10_25";
  const valid = pro
    ? key === "deepseek/deepseek-v4-pro"
    : price.schedule === "deepseek_flash_2026_10_25" &&
      [
        "deepseek/deepseek-flash",
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4-flash-vision-exp",
      ].includes(key);
  const rates = pro ? [1320000, 44000, 3960000] : [300000, 6000, 1200000];
  if (
    !valid ||
    price.revision !== "deepseek-2026-10-25-cn2026-v1" ||
    rates.some(
      (v, i) =>
        v !==
        [
          price.input_microusd_per_million,
          price.cached_input_microusd_per_million,
          price.output_microusd_per_million,
        ][i],
    )
  )
    fail("invalid_model_price");
  const utc = new Date(at * 1000),
    beijing = new Date((at + 28800) * 1000);
  if (beijing.getUTCFullYear() !== 2026) fail("model_price_calendar_expired");
  const month = beijing.getUTCMonth() + 1,
    day = beijing.getUTCDate();
  const holidays: Record<number, [number, number]> = {
    1: [1, 3],
    2: [15, 23],
    4: [4, 6],
    5: [1, 5],
    6: [19, 21],
    9: [25, 27],
    10: [1, 7],
  };
  const holiday = holidays[month],
    hour = utc.getUTCHours();
  const peak =
    !(holiday && day >= holiday[0] && day <= holiday[1]) &&
    ![0, 6].includes(utc.getUTCDay()) &&
    ((hour >= 1 && hour <= 3) || (hour >= 6 && hour <= 9));
  if (!peak) {
    price.input_microusd_per_million /= 2;
    price.cached_input_microusd_per_million /= 2;
    price.output_microusd_per_million /= 2;
  }
  price.revision += peak ? ":peak" : ":offpeak";
  delete price.schedule;
  return price;
}

async function reservation(
  env: Env,
  owner: string,
  key: string,
): Promise<ReservationRow | null> {
  return database(env)
    .prepare(
      "SELECT id,account_id,session_id,request_hash,CAST(reserved_microusd AS TEXT) AS reserved_microusd,CAST(settled_microusd AS TEXT) AS settled_microusd,state,execution_finished_at FROM usage_reservations WHERE account_id=? AND idempotency_key=?",
    )
    .bind(owner, key)
    .first<ReservationRow>();
}
async function reserve(
  env: Env,
  owner: string,
  session: string | null,
  id: string,
  key: string,
  hash: string,
  value: string,
  limit: number | null = null,
  at = seconds(),
): Promise<ReservationRow> {
  await database(env)
    .prepare(
      "INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) SELECT ?,?,?,?,?,CAST(? AS INTEGER),'reserved',?,? WHERE NOT EXISTS(SELECT 1 FROM usage_reservations WHERE account_id=? AND idempotency_key=?) AND (? IS NULL OR (SELECT COUNT(*) FROM usage_reservations r WHERE r.account_id=? AND r.state='reserved' AND r.execution_finished_at IS NULL AND r.idempotency_key LIKE 'run:%' AND NOT EXISTS(SELECT 1 FROM execution_leases l WHERE l.reservation_id=r.id AND l.account_id=r.account_id AND l.generation=r.execution_generation AND l.state='no_local_execution'))<?)",
    )
    .bind(
      id,
      owner,
      session,
      key,
      hash,
      value,
      at,
      at,
      owner,
      key,
      limit,
      owner,
      limit,
    )
    .run();
  const row = await reservation(env, owner, key);
  if (!row) fail("run_limit_exceeded", 409);
  if (
    row.request_hash !== hash ||
    row.reserved_microusd !== value ||
    row.id !== id
  )
    fail("idempotency_conflict", 409);
  return row;
}

export async function beginRun(
  env: Env,
  owner: string,
  sessionId: string | null,
  runId: string,
  requestHash: string,
): Promise<ResourceReservation> {
  if (
    await database(env)
      .prepare(
        "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
      )
      .bind(owner)
      .first()
  )
    fail("resource_account_blocked", 402);
  await ensureAllowance(env, owner);
  const { limits } = await accountEntitlement(env, owner);
  let resourceAmount = env.RUN_RESOURCE_RESERVATION_MICROUSD || "20000";
  if (!/^\d+$/.test(resourceAmount) || BigInt(resourceAmount) <= 0n)
    fail("resource_reservation_required");
  resourceAmount = amount(BigInt(resourceAmount));
  const run = await reserve(
    env,
    owner,
    sessionId,
    runId,
    `run:${runId}`,
    requestHash,
    resourceAmount,
    limits.concurrent_runs,
  );
  if (run.state !== "reserved" || run.execution_finished_at !== null)
    fail("run_already_finalized", 409);
  return {
    id: runId,
    owner,
    sessionId,
    runId,
    reservedMicrousd: resourceAmount,
    resourcePricingJson: env.RESOURCE_PRICING_JSON,
  };
}

export async function reserveRun(
  env: Env,
  owner: string,
  sessionId: string | null,
  runId: string,
  requestHash: string,
  model: ModelBillingConfig,
  inputTokensUpperBound = model.context_window,
  completionEvent = "completion:0",
  admitted?: ResourceReservation,
): Promise<RunReservation> {
  integer(inputTokensUpperBound);
  if (inputTokensUpperBound > model.context_window)
    fail("context_budget_exceeded", 400);
  const completionId = `completion_${await sha256hex(stringifyJson([owner, runId, completionEvent]))}`,
    key = `completion:${runId}:${completionEvent}`;
  const previous = await reservation(env, owner, key);
  const receipt = previous
    ? (parseJson<any>(previous.request_hash) as {
        model: ModelBillingConfig;
        input_upper_bound: number;
        price: ModelPrice | null;
      })
    : {
        model,
        input_upper_bound: inputTokensUpperBound,
        price: modelPrice(env, model),
      };
  if (
    stringifyJson(receipt.model) !== stringifyJson(model) ||
    receipt.input_upper_bound !== inputTokensUpperBound
  )
    fail("idempotency_conflict", 409);
  const price = receipt.price,
    reserveAmount = price
      ? amount(
          ceil(
            integer(inputTokensUpperBound) *
              unsignedField(price, "input_microusd_per_million"),
          ) +
            ceil(
              integer(model.max_output_tokens) *
                unsignedField(price, "output_microusd_per_million"),
            ),
        )
      : "0";
  const existingRun = await reservation(env, owner, `run:${runId}`);
  let run: ResourceReservation;
  if (admitted) {
    if (
      admitted.id !== runId ||
      admitted.owner !== owner ||
      admitted.sessionId !== sessionId ||
      !existingRun ||
      existingRun.id !== runId ||
      existingRun.session_id !== sessionId ||
      existingRun.reserved_microusd !== admitted.reservedMicrousd
    )
      fail("idempotency_conflict", 409);
    if (
      existingRun.state !== "reserved" ||
      existingRun.execution_finished_at !== null
    )
      fail("run_already_finalized", 409);
    if (
      await database(env)
        .prepare(
          "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
        )
        .bind(owner)
        .first()
    )
      fail("resource_account_blocked", 402);
    run = admitted;
  } else run = await beginRun(env, owner, sessionId, runId, requestHash);
  const resourceAmount = run.reservedMicrousd;
  let completion: ReservationRow;
  try {
    completion = await reserve(
      env,
      owner,
      sessionId,
      completionId,
      key,
      stringifyJson(receipt),
      reserveAmount,
    );
  } catch (error) {
    if (!existingRun)
      await database(env)
        .prepare(
          "UPDATE usage_reservations SET state='released',execution_finished_at=?,updated_at=? WHERE id=? AND account_id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?) AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?)",
        )
        .bind(Date.now(), seconds(), runId, owner, runId, runId)
        .run();
    throw error;
  }
  if (completion.state !== "reserved")
    fail("completion_already_finalized", 409);
  return {
    id: runId,
    owner,
    sessionId,
    runId,
    completionId,
    completionEvent,
    reservedMicrousd: resourceAmount,
    model,
    inputTokensUpperBound,
    price,
    resourcePricingJson: run.resourcePricingJson ?? env.RESOURCE_PRICING_JSON,
  };
}

interface LedgerCharge {
  resource: string;
  unit: string;
  quantity: bigint;
  amount: string;
  revision: string;
  providerRequestId?: string;
}
async function appendCharge(
  env: Env,
  reservationId: string,
  event: string,
  charge: LedgerCharge,
  at = seconds(),
): Promise<void> {
  const quantity = charge.quantity.toString();
  await database(env)
    .prepare(
      "INSERT INTO usage_ledger(id,reservation_id,event_key,resource,quantity,unit,amount_microusd,price_version,provider_request_id,created_at) SELECT ?,?,?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=? AND event_key=?)",
    )
    .bind(
      crypto.randomUUID(),
      reservationId,
      event,
      charge.resource,
      quantity,
      charge.unit,
      charge.amount,
      charge.revision,
      charge.providerRequestId || null,
      at,
      reservationId,
      event,
    )
    .run();
  const row = await database(env)
    .prepare(
      "SELECT resource,CAST(quantity AS TEXT) AS quantity,unit,CAST(amount_microusd AS TEXT) AS amount,price_version AS revision,provider_request_id FROM usage_ledger WHERE reservation_id=? AND event_key=?",
    )
    .bind(reservationId, event)
    .first<{
      resource: string;
      quantity: string;
      unit: string;
      amount: string;
      revision: string;
      provider_request_id: string | null;
    }>();
  if (
    !row ||
    row.resource !== charge.resource ||
    row.quantity !== quantity ||
    row.unit !== charge.unit ||
    row.amount !== charge.amount ||
    row.revision !== charge.revision ||
    row.provider_request_id !== (charge.providerRequestId || null)
  )
    fail("idempotency_conflict", 409);
}
async function settle(env: Env, id: string, at = seconds()): Promise<void> {
  await database(env)
    .prepare(
      "UPDATE usage_reservations SET state='settled',settled_microusd=(SELECT COALESCE(SUM(amount_microusd),0) FROM usage_ledger WHERE reservation_id=?),updated_at=? WHERE id=? AND state='reserved'",
    )
    .bind(id, at, id)
    .run();
  const row = await database(env)
    .prepare("SELECT state FROM usage_reservations WHERE id=?")
    .bind(id)
    .first<{ state: string }>();
  if (row?.state !== "settled") fail("reservation_finalized", 409);
}
export async function settleRun(
  env: Env,
  run: RunReservation,
  usage: ModelUsage,
  providerRequestId?: string,
): Promise<void> {
  if (usage.reported === false) fail("provider_usage_missing");
  const row = await database(env)
    .prepare(
      "SELECT request_hash FROM usage_reservations WHERE id=? AND account_id=? AND session_id IS ?",
    )
    .bind(run.completionId, run.owner, run.sessionId)
    .first<{ request_hash: string }>();
  if (!row) fail("completion_not_reserved");
  const receipt = parseJson<any>(row.request_hash) as {
    model: ModelBillingConfig;
    input_upper_bound: number;
    price: ModelPrice | null;
  };
  const input = integer(usage.input_tokens),
    output = integer(usage.output_tokens),
    cached = integer(usage.cached_tokens ?? 0);
  if (
    receipt.model.provider !== run.model.provider ||
    receipt.model.model !== run.model.model ||
    cached > input ||
    input > BigInt(receipt.input_upper_bound) ||
    output > BigInt(receipt.model.max_output_tokens)
  )
    fail("completion_reservation_mismatch");
  const price = receipt.price;
  let cost = "0",
    revision = "byok";
  if (price) {
    if (run.model.provider === "openrouter") {
      if (usage.cost === undefined || usage.cost === null)
        fail("openrouter_cost_missing");
      cost = usdToMicrousd(String(usage.cost));
      revision = `openrouter:${price.revision}`;
    } else {
      cost = amount(
        ceil(
          (input - cached) *
            unsignedField(price, "input_microusd_per_million") +
            cached * unsignedField(price, "cached_input_microusd_per_million") +
            output * unsignedField(price, "output_microusd_per_million"),
        ),
      );
      revision = price.revision;
    }
  }
  await appendCharge(env, run.completionId, run.completionEvent, {
    resource: "model",
    unit: "tokens",
    quantity: input + output,
    amount: cost,
    revision,
    providerRequestId,
  });
  await settle(env, run.completionId);
}
export async function endExecution(
  env: Env,
  run: ResourceReservation,
): Promise<void> {
  await database(env)
    .prepare(
      "UPDATE usage_reservations SET execution_finished_at=CAST(? AS INTEGER) WHERE id=? AND account_id=? AND idempotency_key LIKE 'run:%' AND execution_finished_at IS NULL",
    )
    .bind(String(Date.now()), run.id, run.owner)
    .run();
}
export async function releaseRun(env: Env, run: RunReservation): Promise<void> {
  await database(env).batch(
    [run.completionId, run.id].map((id) =>
      database(env)
        .prepare(
          "UPDATE usage_reservations SET state='released',updated_at=? WHERE id=? AND account_id=? AND state='reserved'",
        )
        .bind(seconds(), id, run.owner),
    ),
  );
  const rows = await database(env)
    .prepare(
      "SELECT state FROM usage_reservations WHERE account_id=? AND id IN (?,?)",
    )
    .bind(run.owner, run.completionId, run.id)
    .all<{ state: string }>();
  if (
    rows.results.length !== 2 ||
    rows.results.some((row) => row.state !== "released")
  )
    fail("reservation_finalized", 409);
  await endExecution(env, run);
}
interface Tariff {
  resource: string;
  unit: string;
  microusd_numerator: string | number;
  quantity_denominator: string | number;
  price_version: string;
}
function tariff(
  env: Env,
  resource: string,
  unit: string,
  pinned?: string,
): Tariff {
  const pricing = parseJson<any>(
    pinned || env.RESOURCE_PRICING_JSON || "{}",
  ) as {
    version: string;
    tariffs: Tariff[];
  };
  const found = pricing.tariffs?.find(
    (t) => t.resource === resource && t.unit === unit,
  );
  if (
    !found ||
    !pricing.version ||
    found.price_version !== pricing.version ||
    unsignedField(found, "microusd_numerator") <= 0n ||
    unsignedField(found, "quantity_denominator") <= 0n
  )
    fail("resource_tariff_missing");
  return found;
}
export async function requireResource(
  env: Env,
  run: ResourceReservation,
  event: string,
  resource: string,
  unit: string,
): Promise<void> {
  if (!event || event.length > 256) fail("invalid_resource_event");
  const rate = tariff(env, resource, unit, run.resourcePricingJson);
  await database(env)
    .prepare(
      "INSERT INTO resource_observations(run_id,account_id,session_id,event_key,resource,unit,quantity,price_version,observed_at,status) SELECT ?,?,?,?,?,?,NULL,?,NULL,'pending' WHERE EXISTS(SELECT 1 FROM usage_reservations WHERE id=? AND account_id=? AND session_id IS ? AND state='reserved') ON CONFLICT(run_id,event_key) DO NOTHING",
    )
    .bind(
      run.id,
      run.owner,
      run.sessionId,
      event,
      resource,
      unit,
      rate.price_version,
      run.id,
      run.owner,
      run.sessionId,
    )
    .run();
  const row = await database(env)
    .prepare(
      "SELECT resource,unit,price_version FROM resource_observations WHERE run_id=? AND event_key=?",
    )
    .bind(run.id, event)
    .first<{ resource: string; unit: string; price_version: string }>();
  if (
    !row ||
    row.resource !== resource ||
    row.unit !== unit ||
    row.price_version !== rate.price_version
  )
    fail("resource_observation_conflict");
}
export async function recordResource(
  env: Env,
  run: ResourceReservation,
  event: string,
  resource: string,
  unit: string,
  quantity: bigint | number,
): Promise<void> {
  const count = typeof quantity === "bigint" ? quantity : integer(quantity);
  if (count < 0n || count > maxMoney) fail("invalid_resource_quantity");
  await requireResource(env, run, event, resource, unit);
  const row = await database(env)
    .prepare(
      "SELECT quantity,status FROM resource_observations WHERE run_id=? AND event_key=?",
    )
    .bind(run.id, event)
    .first<{ quantity: string | null; status: string }>();
  if (row?.quantity !== null && row?.quantity !== count.toString())
    fail("resource_observation_conflict");
  if (row?.status === "observed") return;
  const rate = tariff(env, resource, unit, run.resourcePricingJson);
  await appendCharge(env, run.id, `resource:${event}`, {
    resource,
    unit,
    quantity: count,
    amount: amount(
      ceil(
        count * unsignedField(rate, "microusd_numerator"),
        unsignedField(rate, "quantity_denominator"),
      ),
    ),
    revision: rate.price_version,
  });
  await database(env)
    .prepare(
      "UPDATE resource_observations SET quantity=?,status='observed',observed_at=? WHERE run_id=? AND account_id=? AND event_key=? AND (quantity IS NULL OR quantity=?)",
    )
    .bind(
      count.toString(),
      Date.now(),
      run.id,
      run.owner,
      event,
      count.toString(),
    )
    .run();
}
export async function finishRun(
  env: Env,
  run: ResourceReservation,
): Promise<void> {
  await endExecution(env, run);
  await database(env)
    .prepare(
      "UPDATE usage_reservations SET state='settled',settled_microusd=(SELECT COALESCE(SUM(amount_microusd),0) FROM usage_ledger WHERE reservation_id=?1),updated_at=?2 WHERE id=?1 AND account_id=?3 AND state='reserved' AND EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1 AND account_id=?3) AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1 AND status='pending')",
    )
    .bind(run.id, seconds(), run.owner)
    .run();
  const row = await database(env)
    .prepare("SELECT state FROM usage_reservations WHERE id=? AND account_id=?")
    .bind(run.id, run.owner)
    .first<{ state: string }>();
  if (!row) fail("reservation_not_found");
  if (row.state === "released") fail("reservation_finalized", 409);
  if (row.state !== "settled") fail("resource_reconciliation_pending");
}

interface RetainedObject {
  object_key: string;
  account_id: string;
  session_id: string | null;
  size_bytes: string;
  billed_through_ms: number;
  removed_at_ms: number | null;
}
interface RetentionInterval {
  interval_start_ms: number;
  interval_end_ms: number;
  quantity: string;
  amount_microusd: string;
  tariff_json: string;
  reservation_id: string;
}
export async function registerStorageObject(
  env: Env,
  owner: string,
  session: string | null,
  key: string,
  bytes: bigint | number,
  created = Date.now(),
): Promise<void> {
  const size = typeof bytes === "bigint" ? bytes : integer(bytes);
  if (!key || size < 0n || size > maxMoney) fail("invalid_storage_observation");
  await database(env)
    .prepare(
      "INSERT INTO resource_storage_objects(object_key,account_id,session_id,size_bytes,retained_from_ms,billed_through_ms,removed_at_ms,status) VALUES(?,?,?,?,?,?,NULL,'active') ON CONFLICT(object_key) DO NOTHING",
    )
    .bind(key, owner, session, size.toString(), created, created)
    .run();
  const row = await database(env)
    .prepare(
      "SELECT account_id,session_id,size_bytes FROM resource_storage_objects WHERE object_key=?",
    )
    .bind(key)
    .first<{
      account_id: string;
      session_id: string | null;
      size_bytes: string;
    }>();
  if (
    !row ||
    row.account_id !== owner ||
    row.session_id !== session ||
    row.size_bytes !== size.toString()
  )
    fail("storage_object_conflict");
}
export async function removeStorageObject(
  env: Env,
  key: string,
  removed = Date.now(),
): Promise<void> {
  await database(env)
    .prepare(
      "UPDATE resource_storage_objects SET removed_at_ms=?,status='removed' WHERE object_key=? AND removed_at_ms IS NULL AND retained_from_ms<=? AND billed_through_ms<=?",
    )
    .bind(removed, key, removed, removed)
    .run();
}
async function retentionInterval(
  env: Env,
  object: RetainedObject,
  cutoff: number,
  rate: Tariff,
): Promise<RetentionInterval> {
  const pending = () =>
    database(env)
      .prepare(
        "SELECT interval_start_ms,interval_end_ms,quantity,amount_microusd,tariff_json,reservation_id FROM resource_storage_deficits WHERE object_key=? AND status='pending' ORDER BY interval_start_ms LIMIT 1",
      )
      .bind(object.object_key)
      .first<RetentionInterval>();
  const previous = await pending();
  if (previous) return previous;
  const size = BigInt(object.size_bytes),
    start = object.billed_through_ms;
  const requestedEnd = Math.min(cutoff, object.removed_at_ms ?? cutoff);
  const maxDuration = maxMoney / (size || 1n),
    requestedDuration = BigInt(requestedEnd - start);
  const duration =
    requestedDuration < maxDuration ? requestedDuration : maxDuration;
  if (duration <= 0n) fail("invalid_storage_interval");
  const end = start + Number(duration),
    quantity = size * duration,
    cost = amount(
      ceil(
        quantity * unsignedField(rate, "microusd_numerator"),
        unsignedField(rate, "quantity_denominator"),
      ),
    );
  const keyBytes = new TextEncoder().encode(object.object_key).length;
  const id = `storage_${await sha256hex(`${keyBytes}:${object.object_key}:${start}:${end}`)}`;
  await database(env)
    .prepare(
      "INSERT INTO resource_storage_deficits(object_key,account_id,session_id,interval_start_ms,interval_end_ms,quantity,amount_microusd,price_version,tariff_json,reservation_id,status) SELECT ?,?,?,?,?,?,?,?,?,?,'pending' WHERE EXISTS(SELECT 1 FROM resource_storage_objects WHERE object_key=? AND billed_through_ms=?) AND NOT EXISTS(SELECT 1 FROM resource_storage_deficits WHERE object_key=? AND status='pending') ON CONFLICT DO NOTHING",
    )
    .bind(
      object.object_key,
      object.account_id,
      object.session_id,
      start,
      end,
      quantity.toString(),
      cost,
      rate.price_version,
      stringifyJson(rate),
      id,
      object.object_key,
      start,
      object.object_key,
    )
    .run();
  const row = await pending();
  if (!row) fail("storage_interval_race");
  return row;
}
export async function reconcileStorage(
  env: Env,
  at = Date.now(),
): Promise<void> {
  const cutoff = at - (at % 900000),
    rate = tariff(env, "r2_storage", "byte_ms");
  const cursor =
    (
      await database(env)
        .prepare(
          "SELECT value FROM resource_system_state WHERE key='r2_storage_cursor'",
        )
        .first<{ value: string }>()
    )?.value || "";
  const objects = await database(env)
    .prepare(
      "SELECT object_key,account_id,session_id,size_bytes,billed_through_ms,removed_at_ms FROM resource_storage_objects WHERE object_key>? AND billed_through_ms<MIN(?,COALESCE(removed_at_ms,?)) ORDER BY object_key LIMIT 64",
    )
    .bind(cursor, cutoff, cutoff)
    .all<RetainedObject>();
  for (const object of objects.results) {
    try {
      const interval = await retentionInterval(env, object, cutoff, rate),
        frozen = parseJson<any>(interval.tariff_json) as Tariff;
      await reserve(
        env,
        object.account_id,
        object.session_id,
        interval.reservation_id,
        `retention:${interval.reservation_id}`,
        interval.reservation_id,
        interval.amount_microusd,
      );
      await appendCharge(env, interval.reservation_id, "retention", {
        resource: "r2_storage",
        unit: "byte_ms",
        quantity: BigInt(interval.quantity),
        amount: interval.amount_microusd,
        revision: frozen.price_version,
      });
      await settle(env, interval.reservation_id);
      await database(env).batch([
        database(env)
          .prepare(
            "UPDATE resource_storage_objects SET billed_through_ms=? WHERE object_key=? AND billed_through_ms=? AND EXISTS(SELECT 1 FROM usage_reservations WHERE id=? AND state='settled')",
          )
          .bind(
            interval.interval_end_ms,
            object.object_key,
            interval.interval_start_ms,
            interval.reservation_id,
          ),
        database(env)
          .prepare(
            "UPDATE resource_storage_deficits SET status='settled' WHERE object_key=? AND reservation_id=? AND EXISTS(SELECT 1 FROM resource_storage_objects WHERE object_key=? AND billed_through_ms>=?)",
          )
          .bind(
            object.object_key,
            interval.reservation_id,
            object.object_key,
            interval.interval_end_ms,
          ),
        database(env)
          .prepare(
            "DELETE FROM resource_account_blocks WHERE account_id=? AND reason='storage_debt' AND NOT EXISTS(SELECT 1 FROM resource_storage_deficits WHERE account_id=? AND status='pending')",
          )
          .bind(object.account_id, object.account_id),
      ]);
    } catch (error) {
      await database(env)
        .prepare(
          "INSERT INTO resource_account_blocks(account_id,reason,updated_at) VALUES(?,'storage_debt',?) ON CONFLICT(account_id) DO UPDATE SET reason='storage_debt',updated_at=excluded.updated_at",
        )
        .bind(object.account_id, at)
        .run();
      console.error(
        stringifyJson({
          event: "storage.reconciliation_pending",
          account_id: object.account_id,
          object_key: object.object_key,
          error: String(error),
        }),
      );
    }
  }
  const next =
    objects.results.length === 64 ? objects.results.at(-1)!.object_key : "";
  await database(env)
    .prepare(
      "INSERT INTO resource_system_state(key,value) VALUES('r2_storage_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(next)
    .run();
}

export async function reserveAccountResources(
  env: Env,
  owner: string,
  operationId: string,
  resourceAmount = env.RUN_RESOURCE_RESERVATION_MICROUSD || "20000",
): Promise<ResourceReservation> {
  if (
    !operationId ||
    !/^\d+$/.test(resourceAmount) ||
    BigInt(resourceAmount) <= 0n
  )
    fail("invalid_resource_reservation");
  resourceAmount = amount(BigInt(resourceAmount));
  if (
    await database(env)
      .prepare(
        "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
      )
      .bind(owner)
      .first()
  )
    fail("resource_account_blocked", 402);
  await ensureAllowance(env, owner);
  await reserve(
    env,
    owner,
    null,
    operationId,
    `maintenance:${operationId}`,
    `account:${new TextEncoder().encode(owner).length}:${owner}:${operationId}`,
    resourceAmount,
  );
  return {
    id: operationId,
    owner,
    sessionId: null,
    runId: operationId,
    reservedMicrousd: resourceAmount,
    resourcePricingJson: env.RESOURCE_PRICING_JSON,
  };
}

export async function reserveSessionResources(
  env: Env,
  owner: string,
  sessionId: string,
  operationId: string,
  resourceAmount = env.RUN_RESOURCE_RESERVATION_MICROUSD || "20000",
): Promise<ResourceReservation> {
  if (
    !operationId ||
    !/^\d+$/.test(resourceAmount) ||
    BigInt(resourceAmount) <= 0n
  )
    fail("invalid_resource_reservation");
  resourceAmount = amount(BigInt(resourceAmount));
  if (
    await database(env)
      .prepare(
        "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
      )
      .bind(owner)
      .first()
  )
    fail("resource_account_blocked", 402);
  await ensureAllowance(env, owner);
  const bytes = new TextEncoder();
  await reserve(
    env,
    owner,
    sessionId,
    operationId,
    `maintenance:${operationId}`,
    `${bytes.encode(owner).length}:${owner}:${bytes.encode(sessionId).length}:${sessionId}:${operationId}`,
    resourceAmount,
    null,
    Date.now(),
  );
  return {
    id: operationId,
    owner,
    sessionId,
    runId: operationId,
    reservedMicrousd: resourceAmount,
    resourcePricingJson: env.RESOURCE_PRICING_JSON,
  };
}

export interface HostedServiceHold {
  id: string;
  owner: string;
  sessionId: string | null;
  operationId: string;
  ceilingMicrousd: string;
  platformFunded: boolean;
  revision: string;
  unit: "generated_image" | "provider_request";
  service: string;
  requestDigest: string;
}
export async function reserveHostedService(
  env: Env,
  owner: string,
  sessionId: string | null,
  operationId: string,
  reservationMicrousd: string | number,
  platformFunded: boolean,
  options: {
    service?: string;
    revision?: string;
    unit?: "generated_image" | "provider_request";
    requestDigest?: string;
  } = {},
): Promise<HostedServiceHold> {
  await ensureAllowance(env, owner);
  if (
    await database(env)
      .prepare(
        "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
      )
      .bind(owner)
      .first()
  )
    fail("resource_account_blocked", 402);
  const service = options.service || "reported_cost",
    id = `tool_${await sha256hex(stringifyJson([owner, operationId, service]))}`;
  const hold: HostedServiceHold = {
    id,
    owner,
    sessionId,
    operationId,
    ceilingMicrousd: platformFunded ? amount(BigInt(reservationMicrousd)) : "0",
    platformFunded,
    revision: options.revision || "reported-cost-v1",
    unit: options.unit || "generated_image",
    service,
    requestDigest: options.requestDigest || operationId,
  };
  const hash = await sha256hex(stringifyJson(hold));
  const row = await reserve(
    env,
    owner,
    sessionId,
    id,
    `tool:${service}:${operationId}`,
    hash,
    hold.ceilingMicrousd,
  );
  if (row.state !== "reserved") fail("tool_service_hold_finalized", 409);
  return hold;
}
export async function settleHostedService(
  env: Env,
  hold: HostedServiceHold,
  costMicrousd: string | number,
  eventKey = "upstream",
  providerRequestId?: string,
  quantity = 1,
): Promise<void> {
  const charge = hold.platformFunded ? amount(BigInt(costMicrousd)) : "0";
  if (BigInt(charge) > BigInt(hold.ceilingMicrousd))
    fail("tool_service_cost_exceeds_hold");
  await appendCharge(env, hold.id, eventKey, {
    resource: "model",
    unit: hold.unit,
    quantity: integer(quantity),
    amount: charge,
    revision: hold.revision,
    providerRequestId,
  });
  await settle(env, hold.id);
}

const D1_DECLARE_SQL = `INSERT INTO resource_observations(run_id,account_id,session_id,event_key,resource,unit,quantity,price_version,observed_at,status) SELECT ?1,?2,?3,?4,'d1',?5,NULL,?6,NULL,'pending' WHERE EXISTS(SELECT 1 FROM usage_reservations WHERE id=?1 AND account_id=?2 AND session_id IS ?3 AND state='reserved') ON CONFLICT(run_id,event_key) DO NOTHING`;
const D1_READ_SQL = `SELECT resource,unit,quantity,price_version,status FROM resource_observations WHERE run_id=?1 AND account_id=?2 AND session_id IS ?3 AND event_key=?4`;
const D1_APPEND_SQL = `INSERT INTO usage_ledger(id,reservation_id,event_key,resource,quantity,unit,amount_microusd,price_version,provider_request_id,created_at) SELECT ?9,?1,?8,'d1',CAST(?7 AS INTEGER),?5,CAST(?10 AS INTEGER),?6,NULL,CAST(?11 AS INTEGER) WHERE EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?1 AND account_id=?2 AND session_id IS ?3 AND event_key=?4 AND resource='d1' AND unit=?5 AND price_version=?6 AND status='pending') AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?1 AND event_key=?8)`;
const D1_OBSERVE_SQL = `UPDATE resource_observations SET quantity=?7,status='observed',observed_at=CAST(?11 AS INTEGER) WHERE run_id=?1 AND account_id=?2 AND session_id IS ?3 AND event_key=?4 AND resource='d1' AND unit=?5 AND price_version=?6 AND status='pending' AND EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?1 AND event_key=?8 AND resource='d1' AND quantity=CAST(?7 AS INTEGER) AND unit=?5 AND amount_microusd=CAST(?10 AS INTEGER) AND price_version=?6 AND provider_request_id IS NULL)`;
const D1_VERIFY_SQL = `SELECT o.resource,o.unit,o.quantity,o.price_version,o.status,l.resource AS ledger_resource,CAST(l.quantity AS TEXT) AS ledger_quantity,l.unit AS ledger_unit,CAST(l.amount_microusd AS TEXT) AS ledger_amount,l.price_version AS ledger_price,l.provider_request_id AS ledger_provider FROM resource_observations o LEFT JOIN usage_ledger l ON l.reservation_id=o.run_id AND l.event_key=?8 WHERE o.run_id=?1 AND o.account_id=?2 AND o.session_id IS ?3 AND o.event_key=?4`;

async function accountingBatch(
  env: Env,
  statements: D1PreparedStatement[],
): Promise<D1Result[]> {
  try {
    return await database(env).batch(statements);
  } catch {
    return database(env).batch(statements);
  }
}
export async function requireD1(
  env: Env,
  run: ResourceReservation,
  event: string,
): Promise<void> {
  const statements: D1PreparedStatement[] = [],
    expected: { unit: string; revision: string }[] = [];
  for (const [suffix, unit] of [
    ["read", "rows_read"],
    ["write", "rows_written"],
  ]) {
    const key = `${event}:${suffix}`;
    if (key.length > 256) fail("invalid_resource_event");
    const rate = tariff(env, "d1", unit!, run.resourcePricingJson),
      args = [run.id, run.owner, run.sessionId, key, unit!, rate.price_version];
    statements.push(
      database(env)
        .prepare(D1_DECLARE_SQL)
        .bind(...args),
      database(env)
        .prepare(D1_READ_SQL)
        .bind(...args.slice(0, 4)),
    );
    expected.push({ unit: unit!, revision: rate.price_version });
  }
  const results = await accountingBatch(env, statements);
  for (let i = 0; i < expected.length; i++) {
    const row = results[i * 2 + 1]?.results?.[0] as
        { resource: string; unit: string; price_version: string } | undefined,
      entry = expected[i]!;
    if (
      !row ||
      row.resource !== "d1" ||
      row.unit !== entry.unit ||
      row.price_version !== entry.revision
    )
      fail("resource_observation_conflict");
  }
}
export async function recordD1(
  env: Env,
  run: ResourceReservation,
  event: string,
  result: D1Result,
): Promise<void> {
  const read = result.meta?.rows_read,
    written = result.meta?.rows_written;
  if (
    !Number.isSafeInteger(read) ||
    read < 0 ||
    !Number.isSafeInteger(written) ||
    written < 0
  )
    fail("d1_usage_metadata_missing");
  const statements: D1PreparedStatement[] = [],
    expected: {
      unit: string;
      quantity: string;
      cost: string;
      revision: string;
    }[] = [];
  for (const [suffix, unit, count] of [
    ["read", "rows_read", read],
    ["write", "rows_written", written],
  ] as const) {
    const key = `${event}:${suffix}`,
      rate = tariff(env, "d1", unit, run.resourcePricingJson),
      quantity = integer(count).toString();
    const cost = amount(
      ceil(
        BigInt(quantity) * unsignedField(rate, "microusd_numerator"),
        unsignedField(rate, "quantity_denominator"),
      ),
    );
    const args = [
      run.id,
      run.owner,
      run.sessionId,
      key,
      unit,
      rate.price_version,
      quantity,
      `resource:${key}`,
      crypto.randomUUID(),
      cost,
      String(Date.now()),
    ];
    statements.push(
      database(env)
        .prepare(D1_APPEND_SQL)
        .bind(...args),
      database(env)
        .prepare(D1_OBSERVE_SQL)
        .bind(...args),
      database(env)
        .prepare(D1_VERIFY_SQL)
        .bind(...args.slice(0, 8)),
    );
    expected.push({ unit, quantity, cost, revision: rate.price_version });
  }
  const results = await accountingBatch(env, statements);
  for (let i = 0; i < expected.length; i++) {
    const row = results[i * 3 + 2]?.results?.[0] as
        Record<string, unknown> | undefined,
      entry = expected[i]!;
    if (
      !row ||
      row.resource !== "d1" ||
      row.unit !== entry.unit ||
      row.price_version !== entry.revision ||
      row.quantity !== entry.quantity
    )
      fail("resource_observation_conflict");
    if (
      row.ledger_resource !== "d1" ||
      row.ledger_unit !== entry.unit ||
      row.ledger_quantity !== entry.quantity ||
      row.ledger_amount !== entry.cost ||
      row.ledger_price !== entry.revision ||
      row.ledger_provider !== null
    )
      fail("idempotency_conflict", 409);
    if (row.status !== "observed") fail("resource_observation_pending");
  }
}

export function meteredDatabase(
  env: Env,
  run: ResourceReservation,
  scope: string,
): D1Database {
  type Statement = {
    native: D1PreparedStatement;
    sql: string;
    args: unknown[];
  };
  const statements = new WeakMap<object, Statement>();
  let sequence = 0;
  const invocation = crypto.randomUUID();
  async function events(statement: Statement): Promise<string> {
    const identity = await sha256hex(
        stringifyJson([
          scope,
          invocation,
          sequence++,
          statement.sql,
          statement.args,
        ]),
      ),
      event = `d1:${identity}`;
    await requireD1(env, run, event);
    return event;
  }
  async function observe(event: string, result: D1Result): Promise<void> {
    await recordD1(env, run, event, result);
  }
  function prepared(statement: Statement): D1PreparedStatement {
    const proxy = new Proxy(statement.native, {
      get(target, field) {
        if (field === "bind")
          return (...args: unknown[]) =>
            prepared({
              native: target.bind(...args),
              sql: statement.sql,
              args,
            });
        if (field === "all" || field === "run")
          return async () => {
            const names = await events(statement),
              result =
                field === "all" ? await target.all() : await target.run();
            await observe(names, result);
            return result;
          };
        if (field === "first")
          return async (column?: string) => {
            const names = await events(statement),
              result = await target.all<Record<string, unknown>>();
            await observe(names, result);
            const row = result.results[0];
            return row
              ? column === undefined
                ? row
                : (row[column] ?? null)
              : null;
          };
        if (field === "raw")
          return async (options?: { columnNames?: boolean }) => {
            const names = await events(statement),
              result = await target.all<Record<string, unknown>>();
            await observe(names, result);
            const rows = result.results.map((row) => Object.values(row));
            return options?.columnNames && result.results.length
              ? [Object.keys(result.results[0]!), ...rows]
              : rows;
          };
        const value = Reflect.get(target, field, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    statements.set(proxy, statement);
    return proxy;
  }
  const proxy = new Proxy(database(env), {
    get(target, field) {
      if (field === "prepare")
        return (sql: string) =>
          prepared({ native: target.prepare(sql), sql, args: [] });
      if (field === "batch")
        return async (batch: D1PreparedStatement[]) => {
          const source = batch.map((statement) => {
            const original = statements.get(statement);
            if (!original) fail("d1_measurement_scope_mismatch");
            return original;
          });
          const names = [];
          for (const statement of source) names.push(await events(statement));
          const results = await target.batch(
            source.map((statement) => statement.native),
          );
          for (let i = 0; i < results.length; i++)
            await observe(names[i]!, results[i]!);
          return results;
        };
      const value = Reflect.get(target, field, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  rawDatabases.set(proxy, database(env));
  return proxy;
}

export async function reserveStorageCharge(
  env: Env,
  owner: string,
  id: string,
  requestHash: string,
  value: string,
  atMs = Date.now(),
): Promise<ResourceReservation> {
  const reserved = amount(BigInt(value));
  await reserve(env, owner, null, id, id, requestHash, reserved, null, atMs);
  return {
    id,
    owner,
    sessionId: null,
    runId: id,
    reservedMicrousd: reserved,
    resourcePricingJson: env.RESOURCE_PRICING_JSON,
  };
}
export async function appendFinancialCharge(
  env: Env,
  id: string,
  event: string,
  charge: {
    resource: string;
    quantity: string | bigint | number;
    unit: string;
    amount_microusd: string;
    price_version: string;
    provider_request_id?: string;
  },
  atMs = Date.now(),
): Promise<void> {
  const quantity =
    typeof charge.quantity === "number"
      ? integer(charge.quantity)
      : BigInt(charge.quantity);
  if (quantity < 0n || quantity > maxMoney) fail("invalid_resource_quantity");
  await appendCharge(
    env,
    id,
    event,
    {
      resource: charge.resource,
      quantity,
      unit: charge.unit,
      amount: amount(BigInt(charge.amount_microusd)),
      revision: charge.price_version,
      providerRequestId: charge.provider_request_id,
    },
    atMs,
  );
}
export async function settleFinancial(
  env: Env,
  id: string,
  atMs = Date.now(),
): Promise<void> {
  await settle(env, id, atMs);
}

export function financialDatabase(env: Pick<Env, "DB">): D1Database {
  return database(env);
}

export async function releaseUnusedResources(
  env: Env,
  run: ResourceReservation,
): Promise<void> {
  await database(env)
    .prepare(
      "UPDATE usage_reservations SET state='released',updated_at=? WHERE id=? AND account_id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?) AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?)",
    )
    .bind(Date.now(), run.id, run.owner, run.id, run.id)
    .run();
  const row = await database(env)
    .prepare("SELECT state FROM usage_reservations WHERE id=? AND account_id=?")
    .bind(run.id, run.owner)
    .first<{ state: string }>();
  if (!row) fail("reservation_not_found");
  if (row.state === "reserved") await finishRun(env, run);
}
