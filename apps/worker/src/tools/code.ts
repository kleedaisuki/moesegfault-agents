import type { ToolContext, ToolCall, ToolResult } from "../tools.js";
import { withOperation } from "./gate.js";
import { operationIdentity } from "./identity.js";
import { canonicalJson, stringifyJson } from "../json.js";
import { HttpError, id, readJson, json, sha256hex } from "../util.js";
import { readChunkJson, writeChunkJson } from "../persistence.js";
import {
  accountEntitlement,
  meteredDatabase,
  reserveAccountResources,
  recordResource,
  requireResource,
  finishRun,
  releaseUnusedResources,
  type ResourceReservation,
} from "../billing.js";
import { saveBytesIdempotent, type OwnedFile } from "../storage/files.js";
import { ComputeLease } from "./lease.js";
import { normalizeBaseUrl } from "../management/credentials.js";
import {
  CodeTransport,
  boundedBytes,
  boundedJson,
  resolveExecutor,
  type ExecutorProfile,
  type Value,
} from "./code/transport.js";

export const codeDefinition = {
  type: "function",
  name: "__agents_code_interpreter",
  description:
    "Execute Python code in a persistent code container. Imported files are read-only under /mnt/inputs; write generated files under /mnt/data.",
  parameters: {
    type: "object",
    properties: { code: { type: "string", minLength: 1, maxLength: 65536 } },
    required: ["code"],
    additionalProperties: false,
  },
};
export const isCodeTool = (name: string): boolean =>
  name === "__agents_code_interpreter";
const idleMs = 20 * 60 * 1000;
const validCid = (value: unknown): value is string =>
  typeof value === "string" && /^cntr_[a-fA-F0-9]{32}$/.test(value);
interface Options {
  existing?: string;
  memory: string;
  fileIds: string[];
  network: Value;
  timeout: number;
  outputLimit: number;
}
interface Allocation {
  allocation_id: string;
  account_id: string;
  source_session_id: string;
  source_profile: string;
  funding_run_id: string;
  container_id: string | null;
  daemon_boot_id: string | null;
  policy_revision: string | null;
  state: string;
  created_at_ms: number;
  last_used_at_ms: number;
  expires_at_ms: number;
  ended_at_ms: number | null;
  allocation_released_at_ms: number | null;
  executor_kind: string;
  memory_limit: string | null;
  cleanup_run_id: string | null;
  executor_lease_key: string | null;
}
interface Artifact {
  id: string;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
  mime_type: string;
}
interface Outcome {
  id: string;
  container_id: string | null;
  outputs: Value[];
  artifacts: Artifact[];
  artifact_error: string | null;
  error: string | null;
  python_error: boolean;
  timed_out: boolean;
  cancelled: boolean;
  truncated: boolean;
  duration_ms: number;
}
interface Operation {
  fingerprint: string;
  request_fingerprint?: string;
  supervisor_id: string;
  context?: string;
  allocation_id?: string;
  boot?: string;
  submitted: boolean;
  imported: number;
  prepared: boolean;
  published: Value[];
  acknowledged: string[];
  publication_complete: boolean;
  outcome?: Outcome;
  result?: ToolResult;
  executor?: ExecutorProfile;
  native_id: string;
  emitted?: boolean;
  legacy_dispatch?: {
    boot: string;
    request_hash: string;
    kind: "local" | "external";
  };
}
export type CodeEmitter = (event: Value) => Promise<void>;
function catalog(context: ToolContext): D1Database {
  return (
    (context as ToolContext & { codeDatabase?: D1Database }).codeDatabase ??
    context.env.DB
  );
}
function options(raw: Value): Options {
  const container = raw?.container ?? "auto",
    object =
      typeof container === "object" && container !== null ? container : {};
  const existing =
    typeof container === "string" && container !== "auto"
      ? container
      : object.type === "existing"
        ? object.id
        : undefined;
  if (existing && !validCid(existing))
    throw new HttpError(400, "invalid_code_context");
  if (
    typeof container === "object" &&
    !["auto", "existing"].includes(container.type)
  )
    throw new HttpError(400, "invalid_code_container");
  const memory = raw?.allocated_memory ?? object.memory_limit ?? "1g";
  if (!["1g", "4g", "16g", "64g"].includes(memory))
    throw new HttpError(400, "invalid_code_memory");
  const fileIds = existing ? [] : (object.file_ids ?? []);
  if (
    !Array.isArray(fileIds) ||
    fileIds.length > 128 ||
    fileIds.some((file: unknown) => typeof file !== "string" || !file)
  )
    throw new HttpError(400, "invalid_code_input");
  const network = { ...(object.network_policy ?? { type: "disabled" }) };
  if (
    network.domain_secrets != null &&
    (!Array.isArray(network.domain_secrets) || network.domain_secrets.length)
  )
    throw new HttpError(400, "code_network_secrets_unavailable");
  delete network.domain_secrets;
  const allowed =
    network.type === "allowlist" ? ["type", "allowed_domains"] : ["type"];
  if (Object.keys(network).some((key) => !allowed.includes(key)))
    throw new HttpError(400, "invalid_code_network_policy");
  if (
    !["disabled", "allowlist"].includes(network.type) ||
    (network.type === "allowlist" &&
      (!Array.isArray(network.allowed_domains) ||
        network.allowed_domains.some(
          (domain: unknown) => typeof domain !== "string",
        )))
  )
    throw new HttpError(400, "invalid_code_network_policy");
  if (network.type === "allowlist") {
    if (
      network.allowed_domains.length < 1 ||
      network.allowed_domains.length > 100
    )
      throw new HttpError(400, "invalid_code_network_policy");
    for (const domain of network.allowed_domains) {
      try {
        if (/[\s\\/:@?#]/.test(domain)) throw new Error();
        normalizeBaseUrl("openai", `https://${domain}`);
      } catch {
        throw new HttpError(400, "invalid_code_network_policy");
      }
    }
  }
  return {
    existing,
    memory,
    fileIds: [...new Set<string>(fileIds)],
    network,
    timeout: 120000,
    outputLimit: 1048576,
  };
}
async function allocation(
  context: ToolContext,
  cid: string,
): Promise<Allocation | null> {
  return catalog(context)
    .prepare(
      "SELECT * FROM code_contexts WHERE account_id=? AND container_id=?",
    )
    .bind(context.owner, cid)
    .first<Allocation>();
}
async function fundedContext(
  context: ToolContext,
  run: string,
  scope: string,
  pricing?: string,
): Promise<ToolContext> {
  const funding = await context.env.DB.prepare(
    "SELECT session_id,CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=?",
  )
    .bind(run, context.owner)
    .first<{ session_id: string | null; amount: string }>();
  if (!funding) throw new HttpError(409, "run_not_admitted");
  return Object.assign(
    { ...context },
    {
      codeDatabase: meteredDatabase(
        context.env,
        {
          id: run,
          owner: context.owner,
          sessionId: funding.session_id,
          runId: run,
          reservedMicrousd: funding.amount,
          resourcePricingJson:
            pricing ??
            (context as ToolContext & { resourcePricingJson?: string })
              .resourcePricingJson ??
            context.env.RESOURCE_PRICING_JSON,
        },
        scope,
      ),
    },
  );
}
async function fundingRun(context: ToolContext): Promise<string> {
  const explicit = (context as ToolContext & { runId?: string }).runId;
  if (explicit) return explicit;
  const row = await catalog(context)
    .prepare(
      "SELECT id FROM usage_reservations WHERE account_id=? AND session_id=? AND idempotency_key LIKE 'run:%' AND state='reserved' AND execution_finished_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .bind(context.owner, context.sessionId)
    .first<{ id: string }>();
  if (!row) throw new HttpError(409, "run_not_admitted");
  return row.id;
}
async function save(
  context: ToolContext,
  key: string,
  operation: Operation,
): Promise<void> {
  await writeChunkJson(context.state.storage, key, operation);
}
async function pending(
  context: ToolContext,
  operation: string,
  add: boolean,
): Promise<void> {
  const storage = context.state.storage,
    ids = new Set(
      (await storage.get<string[]>("workspace:python-publication-pending")) ??
        [],
    );
  if (add) ids.add(operation);
  else ids.delete(operation);
  await storage.put("workspace:python-publication-pending", [...ids]);
}
async function expire(
  context: ToolContext,
  row: Allocation,
  deleted = false,
  released = false,
): Promise<void> {
  const at = Math.max(Date.now(), row.created_at_ms);
  await catalog(context)
    .prepare(
      "UPDATE code_contexts SET state=?,ended_at_ms=COALESCE(ended_at_ms,?),allocation_released_at_ms=CASE WHEN ? THEN COALESCE(allocation_released_at_ms,?) ELSE allocation_released_at_ms END WHERE allocation_id=? AND account_id=?",
    )
    .bind(
      deleted ? "deleted" : "expired",
      at,
      released ? 1 : 0,
      at,
      row.allocation_id,
      context.owner,
    )
    .run();
}
async function legacyResource(
  context: ToolContext,
  row: Allocation,
): Promise<Value | undefined> {
  const registry = await readChunkJson<Value>(
    context.state.storage,
    "code-resources.v1",
  );
  return registry?.resources?.[row.allocation_id];
}
async function contextPolicy(
  context: ToolContext,
  row: Allocation,
): Promise<Value | undefined> {
  let policy = await context.state.storage.get<Value>(
    `code:policy:${row.allocation_id}`,
  );
  if (policy === undefined) {
    policy = (await legacyResource(context, row))?.policy;
    if (policy !== undefined)
      await context.state.storage.put(
        `code:policy:${row.allocation_id}`,
        policy,
      );
  }
  return policy;
}
async function contextCleanup(
  context: ToolContext,
  row: Allocation,
): Promise<ResourceReservation | undefined> {
  if (!row.cleanup_run_id) return undefined;
  const key = `code:cleanup:${row.allocation_id}`;
  let funding = await context.state.storage.get<ResourceReservation>(key);
  if (funding) return funding;
  const old = (await legacyResource(context, row))?.cleanup;
  if (!old || old.id !== row.cleanup_run_id)
    throw new HttpError(409, "code_executor_cleanup_unfunded");
  const reservation = await context.env.DB.prepare(
    "SELECT CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id IS NULL",
  )
    .bind(old.id, context.owner)
    .first<{ amount: string }>();
  if (!reservation) throw new HttpError(409, "code_executor_cleanup_unfunded");
  funding = {
    id: old.id,
    owner: context.owner,
    sessionId: null,
    runId: old.id,
    reservedMicrousd: reservation.amount,
    resourcePricingJson: stringifyJson(old.pricing),
  };
  await context.state.storage.put(key, funding);
  return funding;
}
async function contextTransport(
  context: ToolContext,
  row: Allocation,
): Promise<CodeTransport> {
  const key = `code:executor:${row.allocation_id}`;
  let profile = await context.state.storage.get<ExecutorProfile>(key);
  if (row.executor_kind === "workspace_daemon" && !profile) {
    const old = (await legacyResource(context, row))?.backend;
    if (
      old?.type === "executor" &&
      old.profile?.route &&
      old.profile?.capabilities
    ) {
      profile = {
        ...old.profile.route,
        capabilities: old.profile.capabilities,
      };
      await context.state.storage.put(key, profile);
    }
  }
  if (row.executor_kind === "workspace_daemon" && !profile)
    throw new HttpError(409, "code_executor_binding_missing");
  return new CodeTransport(context, profile);
}

async function claim(
  context: ToolContext,
  run: string,
  opts: Options,
  transport: CodeTransport,
  operation: Operation,
  key: string,
): Promise<Allocation> {
  let row = await catalog(context)
    .prepare(
      "SELECT * FROM code_contexts WHERE account_id=? AND source_session_id=? AND state IN ('reserved','ready')",
    )
    .bind(context.owner, context.sessionId)
    .first<Allocation>();
  if (row?.state === "ready") {
    const current = await contextTransport(context, row);
    if (
      row.expires_at_ms <= Date.now() ||
      !(await current.live(row.container_id!, row.daemon_boot_id!))
    ) {
      await expire(context, row, false, true);
      await finishCleanup(context, row);
      row = null;
    }
  }
  if (row) {
    const memory =
      row.memory_limit ?? (row.source_profile === "standard4g" ? "4g" : "1g");
    if (memory !== opts.memory)
      throw new HttpError(400, "code_memory_profile_mismatch");
    const pinned = await contextTransport(context, row);
    if (canonicalJson(pinned.executor) !== canonicalJson(transport.executor))
      throw new HttpError(409, "code_resource_binding_changed");
    const policy = await contextPolicy(context, row);
    if (
      policy === undefined ||
      canonicalJson(policy) !== canonicalJson(opts.network)
    )
      throw new HttpError(409, "code_network_policy_conflict");
    return row;
  }
  const at = Date.now(),
    profile = await catalog(context)
      .prepare(
        "SELECT runtime_profile FROM sessions WHERE id=? AND account_id=?",
      )
      .bind(context.sessionId, context.owner)
      .first<{ runtime_profile: string }>();
  if (!profile) throw new HttpError(404, "session_not_found");
  if (
    !transport.executor &&
    opts.memory !== (profile.runtime_profile === "standard4g" ? "4g" : "1g")
  )
    throw new HttpError(400, "code_memory_profile_mismatch");
  if (!transport.executor && !["1g", "4g"].includes(opts.memory))
    throw new HttpError(400, "code_memory_profile_unavailable");
  const { limits } = await accountEntitlement(context.env, context.owner),
    aid = operation.allocation_id ?? id("codealloc");
  operation.allocation_id = aid;
  await save(context, key, operation);
  let cleanup: ResourceReservation | undefined;
  if (transport.executor) {
    cleanup = await reserveAccountResources(
      context.env,
      context.owner,
      `code-cleanup:${aid}`,
    );
    await context.state.storage.put(`code:cleanup:${aid}`, cleanup);
  }
  await context.state.storage.put(`code:preparation-started:${aid}`, false);
  await context.state.storage.put(`code:policy:${aid}`, opts.network);
  if (transport.executor)
    await context.state.storage.put(`code:executor:${aid}`, transport.executor);
  const executorKey = transport.executor
    ? await sha256hex(transport.executor.base_url)
    : null;
  await catalog(context)
    .prepare(
      "INSERT INTO code_contexts(allocation_id,account_id,source_session_id,source_profile,funding_run_id,state,created_at_ms,last_used_at_ms,expires_at_ms,executor_kind,memory_limit,cleanup_run_id,executor_lease_key) SELECT ?1,?2,?3,?4,?5,'reserved',?6,?6,?7,?8,?9,?10,?11 WHERE EXISTS(SELECT 1 FROM usage_reservations WHERE id=?5 AND account_id=?2 AND state='reserved' AND execution_finished_at IS NULL) AND (EXISTS(SELECT 1 FROM code_contexts WHERE account_id=?2 AND source_session_id=?3 AND allocation_released_at_ms IS NULL) OR (SELECT COUNT(DISTINCT source_session_id) FROM code_contexts WHERE account_id=?2 AND allocation_released_at_ms IS NULL)<?12) ON CONFLICT DO NOTHING",
    )
    .bind(
      aid,
      context.owner,
      context.sessionId,
      profile.runtime_profile,
      run,
      at,
      at + idleMs,
      transport.executor ? "workspace_daemon" : "platform",
      opts.memory,
      cleanup?.id ?? null,
      executorKey,
      limits.concurrent_sessions,
    )
    .run();
  row = await catalog(context)
    .prepare(
      "SELECT * FROM code_contexts WHERE allocation_id=? AND account_id=?",
    )
    .bind(aid, context.owner)
    .first<Allocation>();
  if (!row) {
    if (cleanup) await releaseUnusedResources(context.env, cleanup);
    throw new HttpError(
      409,
      transport.executor
        ? "code_executor_or_capacity_busy"
        : "code_context_capacity_exceeded",
    );
  }
  if (transport.executor)
    await context.state.storage.put(`code:executor:${aid}`, transport.executor);
  await context.state.storage.put(`code:policy:${aid}`, opts.network);
  return row;
}
async function prepare(
  context: ToolContext,
  row: Allocation,
  transport: CodeTransport,
  opts: Options,
): Promise<Allocation> {
  if (row.state === "ready") return row;
  await context.state.storage.put(
    `code:preparation-started:${row.allocation_id}`,
    true,
  );
  await transport.ready();
  if (!transport.executor) {
    const lease = new ComputeLease(context);
    await lease.ensure(idleMs);
    await lease.startClock();
  }
  if (transport.executor) {
    const caps = transport.executor.capabilities;
    if (
      !caps.memory_limits.includes(opts.memory) ||
      opts.timeout > caps.max_execution_ms ||
      (opts.network.type === "disabled"
        ? !caps.network_disabled
        : !caps.network_allowlist)
    )
      throw new HttpError(400, "code_executor_policy_unsupported");
  }
  const response = await transport.json("/v1/python/contexts", {
    container_id: null,
    network_policy: opts.network,
    memory_limit: opts.memory,
  });
  if (!response.ok) {
    const body = await boundedJson(response).catch(() => ({}));
    throw new HttpError(
      response.status === 404 ? 404 : response.status === 409 ? 409 : 400,
      body.error === "code_network_policy_conflict"
        ? "code_network_policy_conflict"
        : body.error === "code_memory_profile_mismatch"
          ? "code_memory_profile_mismatch"
          : "code_context_prepare_unavailable",
    );
  }
  const prepared = await boundedJson(response),
    boot = response.headers.get("X-Code-Boot-Id") ?? (await transport.boot());
  if (
    !validCid(prepared.container_id) ||
    !boot ||
    (transport.executor && !response.headers.has("X-Code-Boot-Id"))
  )
    throw new HttpError(502, "code_protocol_error");
  const policy = id("code-policy");
  await catalog(context)
    .prepare(
      "UPDATE code_contexts SET container_id=?,daemon_boot_id=?,policy_revision=?,state='ready' WHERE allocation_id=? AND account_id=? AND state='reserved'",
    )
    .bind(prepared.container_id, boot, policy, row.allocation_id, context.owner)
    .run();
  return {
    ...row,
    container_id: prepared.container_id,
    daemon_boot_id: boot,
    policy_revision: policy,
    state: "ready",
  };
}

async function importFiles(
  context: ToolContext,
  transport: CodeTransport,
  row: Allocation,
  opts: Options,
  operation: Operation,
  key: string,
): Promise<void> {
  let total = 0;
  for (const fileId of opts.fileIds) {
    const file = await catalog(context)
      .prepare(
        "SELECT * FROM space_files WHERE id=? AND account_id=? AND status='processed'",
      )
      .bind(fileId, context.owner)
      .first<OwnedFile>();
    if (!file) throw new HttpError(404, "file_not_found");
    total += file.bytes;
    if (file.bytes > 64 * 1024 * 1024 || total > 512 * 1024 * 1024)
      throw new HttpError(400, "code_input_rejected");
  }
  while (operation.imported < opts.fileIds.length) {
    const fileId = opts.fileIds[operation.imported]!,
      file = await catalog(context)
        .prepare(
          "SELECT * FROM space_files WHERE id=? AND account_id=? AND status='processed'",
        )
        .bind(fileId, context.owner)
        .first<OwnedFile>();
    if (!file) throw new HttpError(404, "file_not_found");
    const run = await reserveAccountResources(
      context.env,
      context.owner,
      `code-input:${operation.supervisor_id}:${fileId}`,
    );
    await requireResource(
      context.env,
      run,
      "file.read",
      "r2_operation",
      "class_b",
    );
    const source = await context.env.WORKSPACES.get(
      file.blob_key ?? file.object_key,
    );
    await recordResource(
      context.env,
      run,
      "file.read",
      "r2_operation",
      "class_b",
      1,
    );
    if (!source || source.size !== file.bytes)
      throw new HttpError(409, "file_not_ready");
    const response = await transport.request(
      `/v1/python/files/${file.id}`,
      "PUT",
      source.body,
      {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(file.bytes),
        "X-Content-Sha256": file.sha256,
        "X-Code-Container": row.container_id!,
      },
      120000,
    );
    if (!response.ok)
      throw new HttpError(
        response.status === 404 ? 404 : 400,
        response.status === 404
          ? "code_container_not_found"
          : "code_input_rejected",
      );
    const imported = await boundedJson(response);
    if (
      imported.container_id !== row.container_id ||
      imported.file_id !== file.id ||
      imported.bytes !== file.bytes ||
      imported.sha256 !== file.sha256 ||
      imported.path !== `/mnt/inputs/${file.id}/content`
    )
      throw new HttpError(502, "code_input_protocol_error");
    operation.imported++;
    await save(context, key, operation);
    await finishRun(context.env, run);
  }
}
function validateOutcome(
  value: Value,
  supervisorId: string,
  cid: string,
): Outcome {
  if (
    value.id !== supervisorId ||
    (value.container_id !== cid &&
      !(
        value.cancelled &&
        value.container_id === null &&
        value.artifacts?.length === 0 &&
        value.outputs?.length === 0 &&
        value.duration_ms === 0
      )) ||
    !Array.isArray(value.outputs) ||
    value.outputs.length > 128 ||
    !Array.isArray(value.artifacts) ||
    value.artifacts.length > 128 ||
    !Number.isSafeInteger(value.duration_ms) ||
    value.duration_ms < 0
  )
    throw new HttpError(502, "code_protocol_error");
  let total = 0;
  for (const artifact of value.artifacts) {
    if (
      !/^pyart_[a-fA-F0-9]{64}$/.test(artifact.id) ||
      !Number.isSafeInteger(artifact.bytes) ||
      artifact.bytes < 0 ||
      artifact.bytes > 16 * 1024 * 1024 ||
      !/^[a-fA-F0-9]{64}$/.test(artifact.sha256) ||
      typeof artifact.filename !== "string" ||
      typeof artifact.mime_type !== "string"
    )
      throw new HttpError(502, "code_protocol_error");
    total += artifact.bytes;
  }
  if (
    new Set(value.artifacts.map((artifact: Artifact) => artifact.id)).size !==
      value.artifacts.length ||
    total > 64 * 1024 * 1024
  )
    throw new HttpError(502, "code_protocol_error");
  return value as Outcome;
}
async function observeCell(
  context: ToolContext,
  transport: CodeTransport,
  operation: Operation,
): Promise<Response> {
  if (!transport.executor && !context.state.container?.running)
    throw new HttpError(409, "code_outcome_unknown");
  if ((await transport.boot()) !== operation.boot)
    throw new HttpError(409, "code_outcome_unknown");
  return transport.request(
    `/v1/python/${operation.supervisor_id}`,
    "GET",
    undefined,
    undefined,
    30000,
  );
}
function pythonRequest(
  operation: Operation,
  opts: Options,
  code: string,
): Value {
  return {
    code,
    container_id: operation.context,
    timeout_ms: opts.timeout,
    max_output_bytes: opts.outputLimit,
    memory_limit: opts.memory,
    network_policy: opts.existing
      ? null
      : opts.network.type === "allowlist"
        ? {
            type: "allowlist",
            allowed_domains: opts.network.allowed_domains,
            domain_secrets: [],
          }
        : opts.network,
  };
}
async function executeCellInner(
  context: ToolContext,
  transport: CodeTransport,
  operation: Operation,
  key: string,
  opts: Options,
  code: string,
): Promise<Outcome> {
  if (operation.legacy_dispatch) {
    const request = pythonRequest(operation, opts, code),
      legacy = operation.legacy_dispatch;
    const expected =
      legacy.kind === "local"
        ? [
            canonicalJson({ ...request, id: operation.supervisor_id }),
            JSON.stringify({ ...request, id: operation.supervisor_id }),
          ]
        : [JSON.stringify(request)];
    let matches = false;
    for (const wire of expected)
      if ((await sha256hex(wire)) === legacy.request_hash) {
        matches = true;
        break;
      }
    if (!matches) throw new HttpError(409, "code_outcome_unknown");
  }
  let response = await observeCell(context, transport, operation);
  if (response.status === 404 && !operation.submitted) {
    if (context.signal?.aborted) throw new HttpError(409, "response_cancelled");
    await pending(context, operation.supervisor_id, true);
    operation.submitted = true;
    await save(context, key, operation);
    if (context.signal?.aborted) {
      await transport.request(
        `/v1/python/${operation.supervisor_id}`,
        "DELETE",
      );
      response = await observeCell(context, transport, operation);
    } else
      try {
        response = await transport.json(
          "/v1/python",
          {
            ...pythonRequest(operation, opts, code),
            id: operation.supervisor_id,
          },
          opts.timeout + 40000,
        );
      } catch {
        response = await observeCell(context, transport, operation);
      }
    if (![200, 202].includes(response.status)) {
      if ([400, 404, 413, 422].includes(response.status)) {
        await pending(context, operation.supervisor_id, false);
        throw new HttpError(
          response.status === 404 ? 404 : 400,
          response.status === 404
            ? "code_container_not_found"
            : "code_request_rejected",
        );
      }
      response = await observeCell(context, transport, operation);
    }
  }
  if (response.status === 404 && operation.submitted)
    throw new HttpError(409, "code_outcome_unknown");
  const deadline = Date.now() + opts.timeout + 40000;
  while (response.status === 202 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    response = await observeCell(context, transport, operation);
  }
  if (!response.ok)
    throw new HttpError(
      response.status === 404 ? 404 : 409,
      response.status === 404
        ? "code_container_not_found"
        : "code_outcome_unknown",
    );
  const outcome = validateOutcome(
    await boundedJson(response),
    operation.supervisor_id,
    operation.context!,
  );
  operation.outcome = outcome;
  await save(context, key, operation);
  return outcome;
}
async function executeCell(
  context: ToolContext,
  transport: CodeTransport,
  operation: Operation,
  key: string,
  opts: Options,
  code: string,
): Promise<Outcome> {
  const cancel = () => {
    void transport
      .request(`/v1/python/${operation.supervisor_id}`, "DELETE")
      .catch((error) =>
        console.error(
          JSON.stringify({
            event: "code.cancel_pending",
            operation: operation.supervisor_id,
            error: String(error),
          }),
        ),
      );
  };
  context.signal?.addEventListener("abort", cancel, { once: true });
  if (context.signal?.aborted) cancel();
  try {
    return await executeCellInner(
      context,
      transport,
      operation,
      key,
      opts,
      code,
    );
  } finally {
    context.signal?.removeEventListener("abort", cancel);
  }
}
function fileReference(file: OwnedFile): Value {
  return {
    file_id: file.id,
    filename: file.filename,
    content_type: file.content_type,
    bytes: file.bytes,
    sha256: file.sha256,
    download_url: `/v1/files/${file.id}/content`,
  };
}
async function publish(
  context: ToolContext,
  transport: CodeTransport,
  operation: Operation,
  key: string,
  outcome: Outcome,
): Promise<void> {
  for (let i = 0; i < outcome.artifacts.length; i++) {
    const artifact = outcome.artifacts[i]!;
    if (!operation.published[i]) {
      const identity = `hosted-code-artifact:${operation.context}:${artifact.id}`;
      const existing = await catalog(context)
        .prepare(
          "SELECT * FROM space_files WHERE account_id=? AND inline_key=? AND status IN ('processed','deleted')",
        )
        .bind(context.owner, await sha256hex(identity))
        .first<OwnedFile>();
      if (existing?.status === "deleted")
        operation.published[i] = {
          deleted: true,
          ordinal: i,
          code: "file_publication_deleted",
        };
      else if (existing) {
        if (
          existing.bytes !== artifact.bytes ||
          existing.sha256 !== artifact.sha256 ||
          existing.filename !== artifact.filename ||
          existing.content_type !== artifact.mime_type
        )
          throw new HttpError(409, "file_publication_conflict");
        operation.published[i] = fileReference(existing);
      } else {
        const response = await transport.request(
          `/v1/python/artifacts/${artifact.id}`,
        );
        if (!response.ok) throw new HttpError(409, "code_artifact_unavailable");
        const bytes = await boundedBytes(response, 16 * 1024 * 1024);
        if (
          bytes.length !== artifact.bytes ||
          response.headers.get("X-Content-Sha256") !== artifact.sha256 ||
          (await sha256hex(bytes)) !== artifact.sha256
        )
          throw new HttpError(502, "code_artifact_checksum_mismatch");
        const file = await saveBytesIdempotent(
          context.env,
          context.owner,
          identity,
          artifact.filename,
          artifact.mime_type,
          bytes,
        );
        operation.published[i] = fileReference(file);
      }
      await save(context, key, operation);
    }
    if (!operation.acknowledged.includes(artifact.id)) {
      const response = await transport.request(
        `/v1/python/artifacts/${artifact.id}`,
        "DELETE",
      );
      if (![204, 404].includes(response.status))
        throw new HttpError(409, "code_artifact_ack_pending");
      operation.acknowledged.push(artifact.id);
      await save(context, key, operation);
    }
  }
  operation.publication_complete = true;
  await save(context, key, operation);
  await pending(context, operation.supervisor_id, false);
}
function nativeItem(
  operation: Operation,
  code: string,
  outcome?: Outcome,
): Value {
  const outputs: Value[] = [];
  for (const output of outcome?.outputs ?? []) {
    if (output.type === "logs" && typeof output.logs === "string")
      outputs.push({ type: "logs", logs: output.logs });
    const index = outcome!.artifacts.findIndex(
        (artifact) => artifact.id === output.artifact_id,
      ),
      file = operation.published[index];
    if (output.type === "image" && file?.content_type?.startsWith("image/"))
      outputs.push({ type: "image", url: file.download_url });
  }
  return {
    id: operation.native_id,
    type: "code_interpreter_call",
    container_id: operation.context,
    code,
    status: outcome
      ? outcome.error || outcome.python_error
        ? "failed"
        : "completed"
      : "in_progress",
    outputs,
  };
}
async function touch(
  context: ToolContext,
  row: Allocation,
  transport: CodeTransport,
): Promise<void> {
  const at = Date.now();
  if (!transport.executor) {
    const lease = new ComputeLease(context);
    await lease.ensure(idleMs);
    await lease.startClock();
  }
  await catalog(context)
    .prepare(
      "UPDATE code_contexts SET last_used_at_ms=MAX(last_used_at_ms,?),expires_at_ms=MAX(expires_at_ms,?) WHERE allocation_id=? AND account_id=? AND state='ready'",
    )
    .bind(at, at + idleMs, row.allocation_id, context.owner)
    .run();
  const alarm = await context.state.storage.getAlarm();
  if (!alarm || alarm > at + 60000)
    await context.state.storage.setAlarm(at + 60000);
}

async function executeCodeCore(
  context: ToolContext,
  call: ToolCall,
  rawOptions: Value,
  emit?: CodeEmitter,
): Promise<ToolResult> {
  let args: Value;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    throw new HttpError(400, "invalid_tool_arguments");
  }
  if (
    !args ||
    Object.keys(args).some((name) => name !== "code") ||
    typeof args.code !== "string" ||
    !args.code.length ||
    new TextEncoder().encode(args.code).length > 65536
  )
    throw new HttpError(400, "invalid_tool_arguments");
  let opts = options(rawOptions);
  const borrowed =
    (context as ToolContext & { borrowedCode?: boolean }).borrowedCode === true;
  const run =
      (borrowed ? (rawOptions as Value)?._funding_run_id : undefined) ??
      (await fundingRun(context)),
    execution =
      (borrowed ? rawOptions?._execution_id : undefined) ??
      (context.round !== undefined
        ? operationIdentity(context, call, "call")
        : ((context as ToolContext & { executionId?: string }).executionId ??
          `${run}:call:${call.call_id ?? call.id ?? ""}`));
  const resourcePricingJson =
    (borrowed ? rawOptions?._resource_pricing_json : undefined) ??
    (context as ToolContext & { resourcePricingJson?: string })
      .resourcePricingJson ??
    context.env.RESOURCE_PRICING_JSON;
  context = await fundedContext(
    context,
    run,
    `code:${context.sessionId}:${execution}`,
    resourcePricingJson,
  );
  if (!call.call_id && !call.id)
    throw new HttpError(500, "tool_operation_identity_missing");
  const scope = await sha256hex(
      JSON.stringify([context.owner, context.sessionId, execution]),
    ),
    key = `typescript:hosted:code:${scope}`,
    requestFingerprint = await sha256hex(
      JSON.stringify([rawOptions, call.arguments]),
    );
  const cached = await readChunkJson<Operation>(context.state.storage, key);
  if (
    cached?.request_fingerprint &&
    cached.request_fingerprint !== requestFingerprint
  )
    throw new HttpError(409, "idempotency_conflict");
  if (cached?.result) return cached.result;
  let owned: Allocation | null = null;
  if (opts.existing) {
    owned = await allocation(context, opts.existing);
    if (!owned || owned.state !== "ready" || owned.expires_at_ms <= Date.now())
      throw new HttpError(404, "code_container_not_found");
    opts = {
      ...opts,
      memory:
        owned.memory_limit ??
        (owned.source_profile === "standard4g" ? "4g" : "1g"),
    };
    if (owned.source_session_id !== context.sessionId) {
      const namespace =
        owned.source_profile === "standard4g"
          ? context.env.SESSION_4G
          : context.env.SESSIONS;
      const source = namespace.get(
        namespace.idFromName(`${context.owner}:${owned.source_session_id}`),
      );
      const cancel = () => {
        void source
          .fetch("https://code.internal/code-resources/cancel", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agents-Code-Owner": context.owner,
            },
            body: JSON.stringify({
              allocation_id: owned!.allocation_id,
              container_id: owned!.container_id,
              execution_id: execution,
            }),
          })
          .then((response) => {
            if (!response.ok)
              throw new Error(`cancel status ${response.status}`);
          })
          .catch((error) =>
            console.error(
              JSON.stringify({
                event: "code.borrowed_cancel_pending",
                execution,
                error: String(error),
              }),
            ),
          );
      };
      context.signal?.addEventListener("abort", cancel, { once: true });
      if (context.signal?.aborted) cancel();
      let response: Response;
      try {
        response = await source.fetch(
          "https://code.internal/code-resources/execute",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Agents-Code-Owner": context.owner,
            },
            body: JSON.stringify({
              allocation_id: owned.allocation_id,
              container_id: owned.container_id,
              call,
              options: {
                ...rawOptions,
                _funding_run_id: run,
                _execution_id: execution,
                _resource_pricing_json: resourcePricingJson,
              },
            }),
          },
        );
      } finally {
        context.signal?.removeEventListener("abort", cancel);
      }
      if (!response.ok) {
        const error = await response.json<Value>().catch(() => ({}));
        throw new HttpError(
          response.status,
          error.error?.code ?? "code_borrowed_unavailable",
        );
      }
      const result = await response.json<ToolResult>();
      if (emit)
        for (const item of result.items ?? []) {
          await emit({
            type: "response.output_item.added",
            item: { ...item, status: "in_progress", code: "", outputs: [] },
          });
          await emit({
            type: "response.code_interpreter_call.in_progress",
            item_id: item.id,
          });
          await emit({
            type: "response.code_interpreter_call_code.delta",
            item_id: item.id,
            delta: args.code,
          });
          await emit({
            type: "response.code_interpreter_call_code.done",
            item_id: item.id,
            code: args.code,
          });
          await emit({
            type: "response.code_interpreter_call.completed",
            item_id: item.id,
          });
          await emit({ type: "response.output_item.done", item });
        }
      await save(context, key, {
        fingerprint: requestFingerprint,
        request_fingerprint: requestFingerprint,
        supervisor_id: await sha256hex(`pyexec_${scope}`),
        context: owned.container_id!,
        allocation_id: owned.allocation_id,
        submitted: true,
        prepared: true,
        imported: 0,
        published: [],
        acknowledged: [],
        publication_complete: true,
        native_id: result.items?.[0]?.id ?? `ci_${scope}`,
        result,
      });
      return result;
    }
  }
  const fingerprint = await sha256hex(JSON.stringify([opts, args.code]));
  let operation = await readChunkJson<Operation>(context.state.storage, key);
  if (operation && operation.fingerprint !== fingerprint)
    throw new HttpError(409, "idempotency_conflict");
  if (operation?.result) return operation.result;
  if (!operation) {
    operation = {
      fingerprint,
      request_fingerprint: requestFingerprint,
      supervisor_id: await sha256hex(`pyexec_${scope}`),
      submitted: false,
      imported: 0,
      prepared: false,
      published: [],
      acknowledged: [],
      publication_complete: false,
      native_id: `hosted_${await sha256hex(execution)}`,
    };
    const old = await readChunkJson<Value>(
      context.state.storage,
      `hosted:code:${scope}`,
    );
    const local = await context.state.storage.get<Value>(
      `workspace:python-dispatch:${operation.supervisor_id}`,
    );
    const external = await context.state.storage.get<Value>(
      `code-executor:dispatch:${operation.supervisor_id}`,
    );
    const dispatch = local ?? external;
    if (dispatch) {
      operation.submitted = true;
      await pending(context, operation.supervisor_id, true);
      operation.boot = dispatch.boot;
      operation.context = old?.context ?? dispatch.context;
      operation.imported = old?.imported ?? opts.fileIds.length;
      operation.legacy_dispatch = {
        boot: dispatch.boot,
        request_hash: dispatch.request_hash,
        kind: local ? "local" : "external",
      };
      operation.outcome = await readChunkJson<Outcome>(
        context.state.storage,
        `hosted:code:${scope}:outcome`,
      );
      operation.context ??= operation.outcome?.container_id ?? undefined;
      operation.published = (old?.published ?? []).map((file: Value) =>
        file
          ? { ...file, download_url: `/v1/files/${file.file_id}/content` }
          : null,
      );
      operation.acknowledged = (old?.acknowledged ?? [])
        .map((value: Value) =>
          typeof value === "number"
            ? operation!.outcome?.artifacts[value]?.id
            : value,
        )
        .filter(Boolean);
      operation.emitted = !!old?.submitted;
      if (!operation.context) throw new HttpError(409, "code_outcome_unknown");
    }
    const cancelled =
      (await context.state.storage.get<boolean>(
        `typescript:code-cancel:${operation.supervisor_id}`,
      )) ??
      (await context.state.storage.get<boolean>(
        `workspace:python-cancel:${operation.supervisor_id}`,
      )) ??
      (await context.state.storage.get<boolean>(
        `code-executor:cancel:${operation.supervisor_id}`,
      ));
    if (cancelled && !dispatch) throw new HttpError(409, "response_cancelled");
    await save(context, key, operation);
  }
  if (context.signal?.aborted && !operation.submitted && !operation.outcome)
    throw new HttpError(409, "response_cancelled");
  if (operation.submitted && !owned) {
    if (!operation.context) throw new HttpError(409, "code_outcome_unknown");
    owned = await allocation(context, operation.context);
    if (!owned) throw new HttpError(409, "code_outcome_unknown");
  }
  let transport: CodeTransport;
  if (owned) {
    transport = await contextTransport(context, owned);
    opts.network = (await contextPolicy(context, owned)) ?? opts.network;
    if (!(await transport.live(owned.container_id!, owned.daemon_boot_id!))) {
      await expire(context, owned, false, true);
      throw new HttpError(
        operation.submitted ? 409 : 404,
        operation.submitted
          ? "code_outcome_unknown"
          : "code_container_not_found",
      );
    }
  } else {
    operation.executor ??=
      rawOptions?._executor_profile ?? (await resolveExecutor(context));
    await save(context, key, operation);
    transport = new CodeTransport(context, operation.executor);
    owned = await claim(context, run, opts, transport, operation, key);
    transport = await contextTransport(context, owned);
    try {
      owned = await prepare(context, owned, transport, opts);
    } catch (error) {
      if (owned.state === "reserved") await expire(context, owned, false, true);
      throw error;
    }
  }
  operation.context = owned.container_id!;
  operation.boot ??= owned.daemon_boot_id!;
  operation.allocation_id = owned.allocation_id;
  operation.prepared = true;
  await save(context, key, operation);
  if (!operation.submitted) await touch(context, owned, transport);
  await importFiles(context, transport, owned, opts, operation, key);
  if (emit && !operation.emitted) {
    await emit({
      type: "response.output_item.added",
      item: { ...nativeItem(operation, args.code), code: "" },
    });
    await emit({
      type: "response.code_interpreter_call.in_progress",
      item_id: operation.native_id,
    });
    await emit({
      type: "response.code_interpreter_call_code.delta",
      item_id: operation.native_id,
      delta: args.code,
    });
    await emit({
      type: "response.code_interpreter_call_code.done",
      item_id: operation.native_id,
      code: args.code,
    });
    await emit({
      type: "response.code_interpreter_call.interpreting",
      item_id: operation.native_id,
    });
    operation.emitted = true;
    await save(context, key, operation);
  }
  const outcome =
    operation.outcome ??
    (await executeCell(context, transport, operation, key, opts, args.code));
  await publish(context, transport, operation, key, outcome);
  if (
    outcome.timed_out ||
    outcome.cancelled ||
    outcome.error === "code_container_expired"
  )
    await expire(context, owned, false, true);
  else await touch(context, owned, transport);
  const files = operation.published.filter((file) => file && !file.deleted),
    deleted = operation.published
      .filter((file) => file?.deleted)
      .map((file) => ({ ordinal: file.ordinal, code: file.code }));
  const result = {
    container_id: operation.context,
    outputs: outcome.outputs
      .filter((output) => output.type === "logs")
      .map((output) => ({ type: "logs", logs: output.logs })),
    files,
    deleted_artifacts: deleted,
    error: outcome.error,
    python_error: outcome.python_error,
    timed_out: outcome.timed_out,
    cancelled: outcome.cancelled,
    truncated: outcome.truncated,
    artifact_error: outcome.artifact_error,
  };
  const item = nativeItem(operation, args.code, outcome);
  operation.result = { output: JSON.stringify(result), items: [item] };
  await save(context, key, operation);
  if (emit) {
    await emit({
      type: "response.code_interpreter_call.completed",
      item_id: operation.native_id,
    });
    await emit({ type: "response.output_item.done", item });
  }
  return operation.result;
}
function publicAllocation(row: Allocation, running: boolean): Value {
  return {
    id: row.container_id,
    object: "container",
    name: "Code Interpreter",
    created_at: Math.floor(row.created_at_ms / 1000),
    last_active_at: Math.floor(row.last_used_at_ms / 1000),
    status: running ? "running" : "expired",
    memory_limit:
      row.memory_limit ?? (row.source_profile === "standard4g" ? "4g" : "1g"),
    expires_after: { anchor: "last_active_at", minutes: 20 },
    agents_cleanup_status:
      row.allocation_released_at_ms !== null
        ? "complete"
        : running
          ? "not_requested"
          : "pending",
  };
}
async function pendingCleanup(
  context: ToolContext,
  aid: string,
  add: boolean,
): Promise<void> {
  const key = "typescript:code-cleanup-pending",
    entries = new Set(
      (await readChunkJson<string[]>(context.state.storage, key)) ?? [],
    );
  if (add) entries.add(aid);
  else entries.delete(aid);
  await writeChunkJson(context.state.storage, key, [...entries]);
}
async function completeCleanup(
  context: ToolContext,
  aid: string,
  cleanup: ResourceReservation,
): Promise<void> {
  const receipt = await context.state.storage.get<{ duration_ms: number }>(
    `code:retire-receipt:${aid}`,
  );
  if (receipt)
    await recordResource(
      context.env,
      cleanup,
      `code.retire:${aid}`,
      "worker",
      "wall_ms",
      receipt.duration_ms,
    );
  await releaseUnusedResources(context.env, cleanup);
}
async function finishCleanup(
  context: ToolContext,
  row: Allocation,
): Promise<void> {
  const cleanup = await contextCleanup(context, row);
  if (!cleanup) return;
  await pendingCleanup(context, row.allocation_id, true);
  await completeCleanup(context, row.allocation_id, cleanup);
  await pendingCleanup(context, row.allocation_id, false);
}

async function retire(
  context: ToolContext,
  row: Allocation,
  deleted: boolean,
): Promise<boolean> {
  const transport = await contextTransport(context, row);
  const receiptKey = `code:retire-receipt:${row.allocation_id}`;
  let receipt = await context.state.storage.get<{ duration_ms: number }>(
    receiptKey,
  );
  if (!receipt && !transport.executor && !context.state.container?.running) {
    await expire(context, row, deleted, true);
    await finishCleanup(context, row);
    return true;
  }
  if (!receipt && (await transport.boot()) !== row.daemon_boot_id) {
    await expire(context, row, deleted, true);
    await finishCleanup(context, row);
    return true;
  }
  const pendingIds = await context.state.storage.get<string[]>(
    "workspace:python-publication-pending",
  );
  if (!receipt && pendingIds?.length)
    throw new HttpError(409, "code_publication_pending");
  const cleanup = await contextCleanup(context, row);
  const event = `code.retire:${row.allocation_id}`;

  if (!receipt) {
    if (cleanup)
      await requireResource(context.env, cleanup, event, "worker", "wall_ms");
    const started = Date.now(),
      response = await transport.request(
        `/v1/python/contexts/${row.container_id}`,
        "DELETE",
      );
    if (response.status === 409) return false;
    if (![204, 404].includes(response.status))
      throw new HttpError(503, "code_context_retire_unavailable");
    receipt = { duration_ms: Date.now() - started };
    await context.state.storage.put(receiptKey, receipt);
  }
  if (cleanup) {
    await recordResource(
      context.env,
      cleanup,
      event,
      "worker",
      "wall_ms",
      receipt.duration_ms,
    );
    await finishCleanup(context, row);
  }
  await expire(context, row, deleted, true);
  return true;
}
async function codeResourceRouteCore(
  context: ToolContext,
  req: Request,
): Promise<Response | undefined> {
  const path = new URL(req.url).pathname;
  if (!path.startsWith("/code-resources/")) return undefined;
  if (req.headers.get("X-Agents-Code-Owner") !== context.owner)
    throw new HttpError(403, "code_resource_owner_mismatch");
  const body = await readJson<Value>(req),
    row = await catalog(context)
      .prepare(
        "SELECT * FROM code_contexts WHERE allocation_id=? AND account_id=? AND source_session_id=?",
      )
      .bind(body.allocation_id, context.owner, context.sessionId)
      .first<Allocation>();
  if (!row || row.container_id !== body.container_id)
    throw new HttpError(404, "code_container_not_found");
  if (path === "/code-resources/cancel") {
    if (typeof body.execution_id !== "string" || !body.execution_id.length)
      throw new HttpError(400, "invalid_code_execution_identity");
    const scope = await sha256hex(
      JSON.stringify([context.owner, context.sessionId, body.execution_id]),
    );
    const wire = await sha256hex(`pyexec_${scope}`);
    await context.state.storage.put(`typescript:code-cancel:${wire}`, true);
    activeCells.get(context.state)?.get(wire)?.abort();
    const transport = await contextTransport(context, row);
    if (transport.executor || context.state.container?.running) {
      const response = await transport.request(`/v1/python/${wire}`, "DELETE");
      if (!response.ok && response.status !== 404)
        throw new HttpError(409, "code_cancel_pending");
    }
    return new Response(null, { status: 204 });
  }
  if (path === "/code-resources/execute")
    return json(
      await executeCode(
        Object.assign({ ...context }, { borrowedCode: true }),
        body.call,
        body.options,
      ),
    );
  if (path === "/code-resources/delete") {
    if (!(await retire(context, row, true)))
      throw new HttpError(409, "code_container_busy");
    return new Response(null, { status: 204 });
  }
  if (path === "/code-resources/inspect") {
    let running = row.state === "ready" && row.expires_at_ms > Date.now();
    if (running) {
      const transport = await contextTransport(context, row);
      running = await transport.live(row.container_id!, row.daemon_boot_id!);
    }
    if (!running && row.state === "ready")
      await expire(context, row, false, false);
    return json(
      publicAllocation(
        { ...row, state: running ? "ready" : "expired" },
        running,
      ),
    );
  }
  throw new HttpError(404, "not_found");
}
async function retireReserved(
  context: ToolContext,
  row: Allocation,
): Promise<boolean> {
  const started =
    (await context.state.storage.get<boolean>(
      `code:preparation-started:${row.allocation_id}`,
    )) ?? (await legacyResource(context, row))?.preparation_started;
  if (started === false) {
    await expire(context, row, false, true);
    await finishCleanup(context, row);
    return true;
  }
  const transport = await contextTransport(context, row);
  if (!transport.executor && !context.state.container?.running) {
    await expire(context, row, false, true);
    await finishCleanup(context, row);
    return true;
  }
  const response = await transport.request("/v1/python/contexts");
  if (response.status === 404) {
    await expire(context, row, false, true);
    await finishCleanup(context, row);
    return true;
  }
  if (!response.ok)
    throw new HttpError(503, "code_context_inspect_unavailable");
  const current = await boundedJson(response);
  if (!validCid(current.container_id))
    throw new HttpError(502, "code_protocol_error");
  const deleted = await transport.request(
    `/v1/python/contexts/${current.container_id}`,
    "DELETE",
  );
  if (deleted.status === 409) return false;
  if (![204, 404].includes(deleted.status))
    throw new HttpError(503, "code_context_retire_unavailable");
  await expire(context, row, false, true);
  await finishCleanup(context, row);
  return true;
}
async function releaseCodeContainer(context: ToolContext): Promise<void> {
  if (context.agent.workspace) return;
  const container = context.state.container;
  let receipt = await context.state.storage.get<{ ended_ms: number | null }>(
    "code:container-release",
  );
  if (!container?.running && !receipt) return;
  if (!receipt) {
    receipt = { ended_ms: null };
    await context.state.storage.put("code:container-release", receipt);
  }
  if (receipt.ended_ms === null) {
    if (!container?.running)
      throw new HttpError(409, "code_resource_disposition_unknown");
    await container.destroy();
    receipt.ended_ms = Date.now();
    await context.state.storage.put("code:container-release", receipt);
  }
  const lease = new ComputeLease(context);
  await lease.finishClock(receipt.ended_ms);
  await lease.release();
  await context.state.storage.delete("code:container-release");
}
async function codeAlarmCore(context: ToolContext): Promise<boolean> {
  const cleanupKey = "typescript:code-cleanup-pending",
    cleanupIds =
      (await readChunkJson<string[]>(context.state.storage, cleanupKey)) ?? [];
  let cleanupPending = false;
  for (const aid of cleanupIds.slice(0, 32)) {
    const hold = await context.state.storage.get<ResourceReservation>(
      `code:cleanup:${aid}`,
    );
    try {
      if (!hold) throw new HttpError(409, "code_executor_cleanup_unfunded");
      await completeCleanup(context, aid, hold);
      await pendingCleanup(context, aid, false);
    } catch (error) {
      cleanupPending = true;
      console.error(
        JSON.stringify({
          event: "code.cleanup_accounting_pending",
          allocation_id: aid,
          error: String(error),
        }),
      );
    }
  }
  const rows = await catalog(context)
    .prepare(
      "SELECT * FROM code_contexts WHERE account_id=? AND source_session_id=? AND allocation_released_at_ms IS NULL",
    )
    .bind(context.owner, context.sessionId)
    .all<Allocation>();
  let retained = false,
    next = Date.now() + 60000;
  for (const row of rows.results) {
    if (row.state === "reserved" && row.expires_at_ms > Date.now()) {
      retained = true;
      next = Math.min(next, row.expires_at_ms);
      continue;
    }
    if (row.state === "ready" && row.expires_at_ms > Date.now()) {
      const transport = await contextTransport(context, row);
      if (await transport.live(row.container_id!, row.daemon_boot_id!)) {
        retained = true;
        next = Math.min(next, row.expires_at_ms);
        continue;
      }
      await expire(context, row, false, true);
      continue;
    }
    const retired = row.container_id
      ? await retire(context, row, false)
      : await retireReserved(context, row);
    if (!retired) retained = true;
  }
  if (retained || cleanupPending || cleanupIds.length > 32)
    await context.state.storage.setAlarm(next);
  else await releaseCodeContainer(context);
  return retained;
}

export async function prepareCodeTool(
  context: Pick<ToolContext, "env" | "owner" | "agent">,
  raw: Value,
): Promise<{ runtime_profile: "basic1g" | "standard4g"; options: Value }> {
  if (Object.keys(raw ?? {}).some((key) => key.startsWith("_")))
    throw new HttpError(400, "invalid_code_tool");
  const opts = options(raw);
  if (
    typeof context.env.HOSTED_TOOL_RUNTIMES === "string" &&
    !context.env.HOSTED_TOOL_RUNTIMES.split(",")
      .map((value) => value.trim())
      .includes("code_interpreter")
  )
    throw new HttpError(
      400,
      "unsupported_tool",
      "Code Interpreter is not enabled on this deployment",
    );
  if (opts.existing) {
    const row = await context.env.DB.prepare(
      "SELECT * FROM code_contexts WHERE account_id=? AND container_id=? AND state='ready' AND expires_at_ms>?",
    )
      .bind(context.owner, opts.existing, Date.now())
      .first<Allocation>();
    if (!row) throw new HttpError(404, "code_container_not_found");
    return { runtime_profile: "basic1g", options: raw };
  }
  const executor = await resolveExecutor(context);
  if (executor) {
    const caps = executor.capabilities;
    if (
      !caps.memory_limits.includes(opts.memory) ||
      opts.timeout > caps.max_execution_ms ||
      (opts.network.type === "disabled"
        ? !caps.network_disabled
        : !caps.network_allowlist)
    )
      throw new HttpError(400, "code_executor_policy_unsupported");
    return {
      runtime_profile: "basic1g",
      options: { ...raw, _executor_profile: executor },
    };
  }
  if (!["1g", "4g"].includes(opts.memory))
    throw new HttpError(400, "code_memory_profile_unavailable");
  const declared =
    typeof context.env.HOSTED_TOOL_CAPABILITIES_JSON === "string"
      ? (JSON.parse(context.env.HOSTED_TOOL_CAPABILITIES_JSON) as Value)
      : null;
  if (
    declared &&
    (!declared.available_container_profiles?.includes(opts.memory) ||
      (opts.network.type === "disabled"
        ? !declared.code_network_disabled
        : !declared.code_network_allowlist))
  )
    throw new HttpError(400, "code_memory_profile_unavailable");
  return {
    runtime_profile: opts.memory === "4g" ? "standard4g" : "basic1g",
    options: raw,
  };
}

export async function pinCodeInputs(
  env: ToolContext["env"],
  owner: string,
  sessionId: string,
  responseId: string,
  declarations: Value[],
): Promise<void> {
  const files = new Set<string>();
  for (const declaration of declarations)
    if (declaration.type === "code_interpreter")
      for (const file of options(declaration).fileIds) files.add(file);
  const statements: D1PreparedStatement[] = [];
  for (const fileId of files) {
    const file = await env.DB.prepare(
      "SELECT * FROM space_files WHERE id=? AND account_id=? AND status='processed'",
    )
      .bind(fileId, owner)
      .first<OwnedFile>();
    if (!file) throw new HttpError(404, "file_not_found");
    statements.push(
      env.DB.prepare(
        "INSERT INTO file_attachment_pins(response_id,file_id,account_id,session_id,object_key,sha256,bytes,created_at_ms) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(response_id,file_id) DO NOTHING",
      ).bind(
        responseId,
        file.id,
        owner,
        sessionId,
        file.object_key,
        file.sha256,
        file.bytes,
        Date.now(),
      ),
    );
  }
  if (statements.length) await env.DB.batch(statements);
}

async function admitCodeCore(
  context: ToolContext,
  rawOptions: Value,
): Promise<void> {
  const run = await fundingRun(context);
  context = await fundedContext(
    context,
    run,
    `code-admission:${context.sessionId}:${run}`,
  );
  const opts = options(rawOptions);
  if (opts.existing) {
    const row = await allocation(context, opts.existing);
    if (row?.source_session_id === context.sessionId) {
      const runtime = await contextTransport(context, row);
      if (
        row.state !== "ready" ||
        row.expires_at_ms <= Date.now() ||
        !(await runtime.live(row.container_id!, row.daemon_boot_id!))
      )
        throw new HttpError(404, "code_container_not_found");
    }
    return;
  }
  const key = `typescript:code-admission:${run}`;
  let operation = await readChunkJson<Operation>(context.state.storage, key);
  if (!operation) {
    operation = {
      fingerprint: await sha256hex(canonicalJson(opts)),
      supervisor_id: "",
      submitted: false,
      imported: 0,
      prepared: false,
      published: [],
      acknowledged: [],
      publication_complete: false,
      native_id: "",
      executor:
        rawOptions?._executor_profile ?? (await resolveExecutor(context)),
    };
    await save(context, key, operation);
  }
  const transport = new CodeTransport(context, operation.executor);
  await claim(context, run, opts, transport, operation, key);
}
async function finishCodeRunCore(context: ToolContext): Promise<void> {
  const run = (context as ToolContext & { runId?: string }).runId;
  if (!run) return;
  const finishKey = `typescript:code-finished:${run}`;
  if (await context.state.storage.get<boolean>(finishKey)) return;
  const funded = await context.env.DB.prepare(
    "SELECT id FROM usage_reservations WHERE id=? AND account_id=?",
  )
    .bind(run, context.owner)
    .first();
  if (!funded) return;
  context = await fundedContext(
    context,
    run,
    `code-finish:${context.sessionId}:${run}`,
  );
  const pending = await catalog(context)
    .prepare(
      "SELECT * FROM code_contexts WHERE account_id=? AND source_session_id=? AND funding_run_id=? AND state='reserved'",
    )
    .bind(context.owner, context.sessionId, run)
    .all<Allocation>();
  let complete = true;
  for (const row of pending.results)
    if (!(await retireReserved(context, row))) {
      complete = false;
      await context.state.storage.setAlarm(Date.now() + 60000);
    }
  if (complete) await context.state.storage.put(finishKey, true);
}

const activeCells = new WeakMap<object, Map<string, AbortController>>();

export async function executeCode(
  context: ToolContext,
  call: ToolCall,
  rawOptions: Value,
  emit?: CodeEmitter,
): Promise<ToolResult> {
  const opts = options(rawOptions);
  if (opts.existing) {
    const row = await allocation(context, opts.existing);
    // Never hold the guest's physical workspace while waiting on a different actor.
    if (row && row.source_session_id !== context.sessionId)
      return executeCodeCore(context, call, rawOptions, emit);
  }
  return withOperation(
    context.state,
    async (operationScope) => {
      const borrowed = (context as ToolContext & { borrowedCode?: boolean })
        .borrowedCode;
      const run =
        (borrowed ? rawOptions?._funding_run_id : undefined) ??
        (await fundingRun(context));
      const execution =
        (borrowed ? rawOptions?._execution_id : undefined) ??
        (context.round !== undefined
          ? operationIdentity(context, call, "call")
          : ((context as ToolContext & { executionId?: string }).executionId ??
            `${run}:call:${call.call_id ?? call.id ?? ""}`));
      const scope = await sha256hex(
        JSON.stringify([context.owner, context.sessionId, execution]),
      );
      const wire = await sha256hex(`pyexec_${scope}`),
        controller = new AbortController();
      let cells = activeCells.get(context.state);
      if (!cells) {
        cells = new Map();
        activeCells.set(context.state, cells);
      }
      cells.set(wire, controller);
      if (
        await context.state.storage.get<boolean>(
          `typescript:code-cancel:${wire}`,
        )
      )
        controller.abort();
      const signal = context.signal
        ? AbortSignal.any([context.signal, controller.signal])
        : controller.signal;
      try {
        return await executeCodeCore(
          { ...context, operationScope, signal },
          call,
          rawOptions,
          emit,
        );
      } finally {
        cells.delete(wire);
      }
    },
    context.operationScope,
  );
}
export async function codeResourceRoute(
  context: ToolContext,
  req: Request,
): Promise<Response | undefined> {
  if (new URL(req.url).pathname === "/code-resources/cancel")
    return codeResourceRouteCore(context, req);
  return withOperation(
    context.state,
    (scope) =>
      codeResourceRouteCore({ ...context, operationScope: scope }, req),
    context.operationScope,
  );
}
export async function codeAlarm(context: ToolContext): Promise<boolean> {
  return withOperation(
    context.state,
    (scope) => codeAlarmCore({ ...context, operationScope: scope }),
    context.operationScope,
  );
}
export async function admitCode(
  context: ToolContext,
  rawOptions: Value,
): Promise<void> {
  return withOperation(
    context.state,
    (scope) => admitCodeCore({ ...context, operationScope: scope }, rawOptions),
    context.operationScope,
  );
}
export async function finishCodeRun(context: ToolContext): Promise<void> {
  return withOperation(
    context.state,
    (scope) => finishCodeRunCore({ ...context, operationScope: scope }),
    context.operationScope,
  );
}
