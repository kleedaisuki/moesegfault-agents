import type { ToolContext } from "../tools.js";
import { ensureAllowance } from "../billing.js";
import { HttpError, randomToken, sha256 } from "../util.js";

interface Tariff {
  resource: string;
  unit: string;
  microusd_numerator: number | string;
  quantity_denominator: number | string;
  price_version: string;
}
interface Pricing {
  version: string;
  tariffs: Tariff[];
}
interface Lease {
  id: string;
  expires_ms: number;
  pricing: Pricing;
  amount: number;
  created_ms: number;
}
interface Clock {
  quantity: number;
  since_ms: number;
  run?: string;
  event?: string;
  end_ms?: number;
}
const duration = 30 * 60 * 1000;
function ceil(n: bigint, d: bigint): bigint {
  return (n + d - 1n) / d;
}
function decode<T>(value: T | string | undefined): T | undefined {
  return typeof value === "string" ? (JSON.parse(value) as T) : value;
}

export class ComputeLease {
  constructor(private readonly context: ToolContext) {}
  private get storage(): DurableObjectStorage {
    return this.context.state.storage;
  }
  async current(): Promise<Lease | undefined> {
    return decode(await this.storage.get<Lease | string>("workspace:lease"));
  }
  async ensure(minRemainingMs = 15 * 60 * 1000): Promise<Lease> {
    const old = await this.current(),
      at = Date.now();
    if (
      !Number.isSafeInteger(minRemainingMs) ||
      minRemainingMs < 0 ||
      minRemainingMs > duration
    )
      throw new HttpError(400, "workspace_lease_horizon_unsupported");
    if (old && old.expires_ms > at + minRemainingMs) return old;
    const { env, owner, sessionId } = this.context;
    await ensureAllowance(env, owner);
    if (
      await env.DB.prepare(
        "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
      )
        .bind(owner)
        .first()
    )
      throw new HttpError(402, "resource_account_blocked");
    let next = decode(
      await this.storage.get<Lease | string>("workspace:lease-next"),
    );
    if (next && old?.id === next.id) {
      await this.storage.delete("workspace:lease-next");
      next = undefined;
    }
    if (next && next.expires_ms <= at + minRemainingMs) {
      await env.DB.prepare(
        "UPDATE usage_reservations SET state='released',updated_at=? WHERE id=? AND account_id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?) AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?)",
      )
        .bind(at, next.id, owner, next.id, next.id)
        .run();
      await this.storage.delete("workspace:lease-next");
      next = undefined;
    }
    if (!next) {
      const pricing = JSON.parse(env.RESOURCE_PRICING_JSON) as Pricing;
      const row = await env.DB.prepare(
        "SELECT runtime_profile FROM sessions WHERE account_id=? AND id=?",
      )
        .bind(owner, sessionId)
        .first<{ runtime_profile: string }>();
      if (!row) throw new HttpError(404, "session_not_found");
      if (row.runtime_profile === "standard4g") {
        const profile = JSON.parse(
          String(env.CONTAINER_PROFILE_PRICING_JSON ?? "{}"),
        ).standard4g;
        if (!profile?.version)
          throw new HttpError(503, "runtime_profile_pricing_not_configured");
        pricing.version = profile.version;
        for (const rate of pricing.tariffs) {
          rate.price_version = profile.version;
          if (rate.resource === "container" && rate.unit === "wall_ms") {
            rate.microusd_numerator = profile.microusd_numerator;
            rate.quantity_denominator = profile.quantity_denominator;
          }
        }
      }
      const rate = pricing.tariffs.find(
        (rate) => rate.resource === "container" && rate.unit === "wall_ms",
      );
      if (!rate) throw new HttpError(503, "resource_tariff_missing");
      const amount =
        ceil(
          BigInt(duration) * BigInt(rate.microusd_numerator),
          BigInt(rate.quantity_denominator),
        ) + BigInt(env.RUN_RESOURCE_RESERVATION_MICROUSD ?? "20000");
      if (amount > BigInt(Number.MAX_SAFE_INTEGER))
        throw new HttpError(500, "workspace_resource_budget_overflow");
      next = {
        id: crypto.randomUUID(),
        expires_ms: at + duration,
        pricing,
        amount: Number(amount),
        created_ms: at,
      };
      await this.storage.put("workspace:lease-next", JSON.stringify(next));
    }
    const hash = await sha256(JSON.stringify(next));
    await env.DB.prepare(
      "INSERT INTO usage_reservations(id,account_id,idempotency_key,request_hash,session_id,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'reserved',?,?) ON CONFLICT(account_id,idempotency_key) DO NOTHING",
    )
      .bind(
        next.id,
        owner,
        `workspace:${sessionId}:${next.id}`,
        hash,
        sessionId,
        next.amount,
        next.created_ms,
        next.created_ms,
      )
      .run();
    const reservation = await env.DB.prepare(
      "SELECT state,request_hash FROM usage_reservations WHERE id=? AND account_id=?",
    )
      .bind(next.id, owner)
      .first<{ state: string; request_hash: string }>();
    if (
      !reservation ||
      reservation.state !== "reserved" ||
      reservation.request_hash !== hash
    )
      throw new HttpError(409, "workspace_lease_already_finalized");
    if (old) {
      await this.finishClock();
      await this.settle(old);
    }
    await this.storage.put({
      "workspace:lease": JSON.stringify(next),
      [`workspace:lease:${next.id}`]: JSON.stringify(next),
    });
    await this.storage.delete("workspace:lease-next");
    return next;
  }
  async startClock(): Promise<void> {
    const clock = await this.storage.get<Clock>("workspace:container-clock");
    if (clock?.quantity) return;
    const lease = await this.current();
    if (!lease) throw new HttpError(500, "workspace_lease_missing");
    const event = `container:${randomToken()}`;
    await this.require(lease, event, "container", "wall_ms");
    await this.storage.put("workspace:container-clock", {
      quantity: 1,
      since_ms: Date.now(),
      run: lease.id,
      event,
    });
  }
  async finishClock(endedAt = Date.now()): Promise<void> {
    const clock = await this.storage.get<Clock>("workspace:container-clock");
    if (!clock?.quantity) return;
    const lease =
      decode(
        await this.storage.get<Lease | string>(`workspace:lease:${clock.run}`),
      ) ?? (await this.current());
    if (!lease || !clock.event)
      throw new HttpError(500, "workspace_lease_missing");
    clock.end_ms ??= endedAt;
    await this.storage.put("workspace:container-clock", clock);
    await this.observe(
      lease,
      clock.event,
      "container",
      "wall_ms",
      clock.end_ms - clock.since_ms,
    );
    await this.storage.put("workspace:container-clock", {
      quantity: 0,
      since_ms: 0,
    });
  }
  async require(
    lease: Lease,
    event: string,
    resource: string,
    unit: string,
  ): Promise<void> {
    const { env, owner, sessionId } = this.context;
    const rate = lease.pricing.tariffs.find(
      (rate) => rate.resource === resource && rate.unit === unit,
    );
    if (!rate) throw new HttpError(503, "resource_tariff_missing");
    const existing = await env.DB.prepare(
      "SELECT account_id,session_id,resource,unit,price_version FROM resource_observations WHERE run_id=? AND event_key=?",
    )
      .bind(lease.id, event)
      .first<{
        account_id: string;
        session_id: string;
        resource: string;
        unit: string;
        price_version: string;
      }>();
    if (existing) {
      if (
        existing.account_id !== owner ||
        existing.session_id !== sessionId ||
        existing.resource !== resource ||
        existing.unit !== unit ||
        existing.price_version !== rate.price_version
      )
        throw new HttpError(409, "resource_observation_conflict");
      return;
    }
    await env.DB.prepare(
      "INSERT INTO resource_observations(run_id,account_id,session_id,event_key,resource,unit,quantity,price_version,observed_at,status) VALUES(?,?,?,?,?,?,NULL,?,NULL,'pending') ON CONFLICT(run_id,event_key) DO NOTHING",
    )
      .bind(
        lease.id,
        owner,
        sessionId,
        event,
        resource,
        unit,
        rate.price_version,
      )
      .run();
  }
  async observe(
    lease: Lease,
    event: string,
    resource: string,
    unit: string,
    quantity: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(quantity) || quantity < 0)
      throw new HttpError(500, "invalid_measurement_interval");
    await this.require(lease, event, resource, unit);
    const { env } = this.context;
    const previous = await env.DB.prepare(
      "SELECT quantity,status FROM resource_observations WHERE run_id=? AND event_key=?",
    )
      .bind(lease.id, event)
      .first<{ quantity: string | null; status: string }>();
    if (previous?.quantity !== null && previous?.quantity !== String(quantity))
      throw new HttpError(409, "resource_observation_conflict");
    if (previous?.status === "observed") return;
    const rate = lease.pricing.tariffs.find(
      (rate) => rate.resource === resource && rate.unit === unit,
    )!;
    const amount = ceil(
      BigInt(quantity) * BigInt(rate.microusd_numerator),
      BigInt(rate.quantity_denominator),
    ).toString();
    await env.DB.prepare(
      "INSERT INTO usage_ledger(id,reservation_id,event_key,resource,quantity,unit,amount_microusd,price_version,created_at) VALUES(?,?,?,?,?,?,CAST(? AS INTEGER),?,?) ON CONFLICT(reservation_id,event_key) DO NOTHING",
    )
      .bind(
        crypto.randomUUID(),
        lease.id,
        `resource:${event}`,
        resource,
        quantity,
        unit,
        amount,
        rate.price_version,
        Date.now(),
      )
      .run();
    await env.DB.prepare(
      "UPDATE resource_observations SET quantity=?,observed_at=?,status='observed' WHERE run_id=? AND event_key=? AND status='pending'",
    )
      .bind(String(quantity), Date.now(), lease.id, event)
      .run();
  }
  async settle(lease: Lease): Promise<void> {
    await this.context.env.DB.prepare(
      "UPDATE usage_reservations SET state='settled',settled_microusd=(SELECT COALESCE(SUM(amount_microusd),0) FROM usage_ledger WHERE reservation_id=?),updated_at=? WHERE id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=? AND status='pending')",
    )
      .bind(lease.id, Date.now(), lease.id, lease.id)
      .run();
    const final = await this.context.env.DB.prepare(
      "SELECT state FROM usage_reservations WHERE id=? AND account_id=?",
    )
      .bind(lease.id, this.context.owner)
      .first<{ state: string }>();
    if (final?.state !== "settled")
      throw new HttpError(409, "resource_reconciliation_pending");
  }
  async release(): Promise<void> {
    await this.finishClock();
    const lease = await this.current();
    if (lease) await this.settle(lease);
    await this.storage.delete("workspace:lease");
  }
}
