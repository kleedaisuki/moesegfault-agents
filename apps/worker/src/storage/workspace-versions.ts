import type { Env } from "../types.js";
import {
  ensureAllowance,
  finishRun,
  recordResource,
  requireResource,
  type ResourceReservation,
} from "../billing.js";
import { HttpError, id, json, seconds } from "../util.js";

type Version = {
  id: string;
  account_id: string;
  session_id: string;
  operation_id: string;
  name: string;
  object_key: string;
  sha256: string;
  format_version: number;
  generation: number;
  archive_bytes: number;
  logical_bytes: number;
  entries: number;
  created_at_ms: number;
};
function publicVersion(row: Version): Record<string, unknown> {
  return {
    id: row.id,
    object: "workspace.version",
    name: row.name,
    session_id: row.session_id,
    sha256: row.sha256,
    format_version: row.format_version,
    generation: row.generation,
    archive_bytes: row.archive_bytes,
    logical_bytes: row.logical_bytes,
    entries: row.entries,
    created_at_ms: row.created_at_ms,
  };
}
function find(
  env: Env,
  owner: string,
  version: string,
): Promise<Version | null> {
  return env.DB.prepare(
    "SELECT * FROM workspace_versions WHERE account_id=? AND id=?",
  )
    .bind(owner, version)
    .first<Version>();
}
async function versions(env: Env, owner: string, url: URL): Promise<Response> {
  let after: string | undefined,
    limit = 50;
  for (const [key, value] of url.searchParams) {
    if (key === "after" && after === undefined) {
      after = value;
      continue;
    }
    if (
      key === "limit" &&
      /^\d+$/.test(value) &&
      Number(value) >= 1 &&
      Number(value) <= 100
    ) {
      limit = Number(value);
      continue;
    }
    if (key === "limit")
      throw new HttpError(
        400,
        "invalid_limit",
        "Limit must be between 1 and 100",
      );
    throw new HttpError(
      400,
      "invalid_query",
      "Unsupported workspace version query",
    );
  }
  const cursor =
    after === undefined ? undefined : await find(env, owner, after);
  if (after !== undefined && !cursor)
    throw new HttpError(
      400,
      "invalid_cursor",
      "Workspace version cursor is unavailable",
    );
  const rows = (
    await env.DB.prepare(
      "SELECT * FROM workspace_versions WHERE account_id=? AND (created_at_ms,id)<(?,?) ORDER BY created_at_ms DESC,id DESC LIMIT ?",
    )
      .bind(
        owner,
        cursor?.created_at_ms ?? Number.MAX_SAFE_INTEGER,
        cursor?.id ?? "~",
        limit + 1,
      )
      .all<Version>()
  ).results;
  const data = rows.slice(0, limit).map(publicVersion),
    more = rows.length > limit,
    last = data.at(-1)?.id ?? null;
  return json({
    object: "list",
    data,
    has_more: more,
    first_id: data[0]?.id ?? null,
    last_id: last,
    next_cursor: more ? last : null,
  });
}
export async function downloadWorkspaceArchive(
  env: Env,
  owner: string,
  version: Pick<
    Version,
    | "id"
    | "session_id"
    | "object_key"
    | "sha256"
    | "format_version"
    | "generation"
    | "archive_bytes"
    | "logical_bytes"
    | "entries"
  >,
  event = "workspace.version.download",
  requestHash = `workspace-version:${version.id}`,
  unavailableCode = "workspace_version_unavailable",
): Promise<Response> {
  await ensureAllowance(env, owner);
  if (
    await env.DB.prepare(
      "SELECT account_id FROM resource_account_blocks WHERE account_id=?",
    )
      .bind(owner)
      .first()
  )
    throw new HttpError(402, "resource_account_blocked");
  const pricing = JSON.parse(env.RESOURCE_PRICING_JSON),
    rate = pricing.tariffs?.find(
      (value: Record<string, unknown>) =>
        value.resource === "r2_operation" && value.unit === "class_b",
    );
  if (
    !rate ||
    BigInt(rate.microusd_numerator) <= 0n ||
    BigInt(rate.quantity_denominator) <= 0n
  )
    throw new HttpError(503, "resource_tariff_missing");
  const numerator = BigInt(rate.microusd_numerator),
    denominator = BigInt(rate.quantity_denominator),
    amount = ((numerator + denominator - 1n) / denominator).toString(),
    operation = id("download");
  await env.DB.prepare(
    "INSERT INTO usage_reservations(id,account_id,idempotency_key,request_hash,session_id,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,?,CAST(? AS INTEGER),'reserved',?,?)",
  )
    .bind(
      operation,
      owner,
      operation,
      requestHash,
      version.session_id,
      amount,
      seconds(),
      seconds(),
    )
    .run();
  const hold: ResourceReservation = {
    id: operation,
    owner,
    sessionId: version.session_id,
    runId: operation,
    reservedMicrousd: amount,
    resourcePricingJson: env.RESOURCE_PRICING_JSON,
  };
  await requireResource(env, hold, event, "r2_operation", "class_b");
  const object = await env.WORKSPACES.get(version.object_key);
  await recordResource(env, hold, event, "r2_operation", "class_b", 1);
  await finishRun(env, hold);
  if (!object || object.size !== version.archive_bytes)
    throw new HttpError(
      409,
      unavailableCode,
      "The persisted workspace version is unavailable; contact support without retrying execution",
    );
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/zstd",
      "Content-Length": String(version.archive_bytes),
      "X-Snapshot-Sha256": version.sha256,
      "X-Snapshot-Generation": String(version.generation),
      "X-Snapshot-Format-Version": String(version.format_version),
      "X-Snapshot-Logical-Bytes": String(version.logical_bytes),
      "X-Snapshot-Entries": String(version.entries),
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="workspace-${version.id.replace(/[^A-Za-z0-9_-]/g, "_")}.tar.zst"`,
    },
  });
}
export async function workspaceVersions(
  req: Request,
  env: Env,
  owner: string,
): Promise<Response | undefined> {
  const url = new URL(req.url),
    prefix = "/v1/space/workspace-versions";
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return;
  if (req.method !== "GET")
    throw new HttpError(
      405,
      "method_not_allowed",
      "Workspace versions are immutable; only reading and downloading are supported",
    );
  const tail = url.pathname.slice(prefix.length).split("/").filter(Boolean);
  if (!tail.length) return versions(env, owner, url);
  if (tail.length > 2 || (tail.length === 2 && tail[1] !== "content"))
    throw new HttpError(404, "not_found", "Workspace version route not found");
  const version = await find(env, owner, tail[0]);
  if (!version)
    throw new HttpError(404, "not_found", "Workspace version not found");
  return tail.length === 1
    ? json(publicVersion(version))
    : downloadWorkspaceArchive(env, owner, version);
}
