import { withOperation, type OperationScope } from "./gate.js";
import { canonicalJson } from "../json.js";
import {
  TraceContext,
  emit,
  checkpointProvenance,
  validatedBuildId,
} from "../telemetry.js";
import { downloadWorkspaceArchive } from "../storage/workspace-versions.js";
import type { ToolContext } from "../tools.js";
import {
  registerStorageObject,
  removeStorageObject,
  accountEntitlement,
  reserveAccountResources,
  requireResource,
  recordResource,
  finishRun,
  type ResourceReservation,
} from "../billing.js";
import { HttpError, id, randomToken, sha256hex } from "../util.js";
import { ComputeLease } from "./lease.js";

type Value = any;
interface BranchPromotion {
  key: string;
  hold: ResourceReservation;
  phase: string;
  uploaded_at_ms?: number;
}
interface Stats {
  archive_bytes: number;
  logical_bytes: number;
  entries: number;
  r2_write_operations: number;
}
interface Manifest {
  format_version: number;
  object_key: string;
  sha256: string;
  stats: Stats;
  generation: number;
  created_at_ms: number;
}
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class WorkspaceRuntime {
  private readonly lease: ComputeLease;
  constructor(
    private readonly context: ToolContext,
    private readonly operationScope:
      | OperationScope
      | undefined = context.operationScope,
  ) {
    this.lease = new ComputeLease(context);
  }
  private operate<T>(
    action: (workspace: WorkspaceRuntime) => Promise<T>,
  ): Promise<T> {
    return withOperation(
      this.context.state,
      (scope) => action(new WorkspaceRuntime(this.context, scope)),
      this.operationScope,
    );
  }
  private get storage(): DurableObjectStorage {
    return this.context.state.storage;
  }
  private get container(): Container {
    const container = this.context.state.container;
    if (!container)
      throw new HttpError(
        503,
        "workspace_startup_unavailable",
        "Session container binding is missing",
      );
    return container;
  }
  private async prefix(): Promise<string> {
    return `workspaces/${await sha256hex(this.context.owner)}/${await sha256hex(this.context.sessionId)}`;
  }
  private async token(): Promise<string> {
    let token = await this.storage.get<string>("workspace:token");
    if (!token) {
      token = randomToken() + randomToken();
      await this.storage.put("workspace:token", token);
    }
    return token;
  }
  async request(
    path: string,
    method = "GET",
    body?: BodyInit,
    headers?: HeadersInit,
    timeout = 10000,
  ): Promise<Response> {
    const h = new Headers(headers);
    h.set("Authorization", `Bearer ${await this.token()}`);
    TraceContext.parse(this.context.traceparent)?.child().inject(h);
    return this.container.getTcpPort(8080).fetch(
      new Request(`http://workspace${path}`, {
        method,
        body,
        headers: h,
        signal: AbortSignal.timeout(timeout),
      }),
    );
  }
  private async jsonRequest(
    path: string,
    value: Value,
    timeout = 10000,
  ): Promise<Response> {
    return this.request(
      path,
      "POST",
      JSON.stringify(value),
      { "Content-Type": "application/json" },
      timeout,
    );
  }
  private check(response: Response): Response {
    if (!response.ok)
      throw new HttpError(
        response.status === 409 ? 409 : 502,
        "workspace_request_failed",
        `Workspace request failed with status ${response.status}`,
      );
    return response;
  }
  async ready(): Promise<void> {
    if (await this.storage.get("workspace:release-intent"))
      await this.release();
    const container = this.container;
    const pending = await this.storage.get<boolean>(
      "workspace:startup-pending",
    );
    if (!container.running) {
      const clock = await this.storage.get<{ quantity: number }>(
        "workspace:container-clock",
      );
      if (clock?.quantity && !pending)
        throw new HttpError(
          409,
          "tool_outcome_unknown",
          "Workspace stopped without a recorded release; the existing resource hold requires reconciliation",
        );
      await this.lease.ensure();
      await this.storage.put("workspace:startup-pending", true);
      await this.lease.startClock();
      const env: Record<string, string> = {
        MAGENTS_DAEMON_TOKEN: await this.token(),
      };
      const source = String(this.context.env.DAEMON_IMAGE_SOURCE ?? "");
      if (/^[0-9a-f]{40}$/.test(source)) {
        const row = await this.context.env.DB.prepare(
          "SELECT runtime_profile FROM sessions WHERE account_id=? AND id=?",
        )
          .bind(this.context.owner, this.context.sessionId)
          .first<{ runtime_profile: string }>();
        env.MAGENTS_CF_ALLOCATION = JSON.stringify({
          memory_limit: row?.runtime_profile === "standard4g" ? "4g" : "1g",
          application_class:
            row?.runtime_profile === "standard4g" ? "Session4G" : "Session",
          image_source: source,
        });
      }
      container.start({ env, enableInternet: true });
    } else {
      await this.lease.ensure();
      await this.lease.startClock();
    }
    const lease = await this.lease.current();
    await container.setInactivityTimeout(
      Math.min(
        15 * 60 * 1000,
        Math.max(1000, (lease?.expires_ms ?? Date.now()) - Date.now()),
      ),
    );
    let boot: string | undefined;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      try {
        const response = await this.request(
          "/health",
          "GET",
          undefined,
          undefined,
          5000,
        );
        if (response.status === 401 || response.status === 403)
          throw new HttpError(503, "workspace_startup_unavailable");
        if (response.ok) {
          const health = await response.json<{ boot_id?: string }>();
          boot = health.boot_id;
          if (boot) break;
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
      }
      await wait(500);
    }
    if (!boot) throw new HttpError(503, "workspace_startup_timeout");
    const oldBoot = await this.storage.get<string>("workspace:boot");
    if (oldBoot !== boot) {
      if (await this.storage.get<boolean>("workspace:seed-pending")) {
        const seed = await this.storage.get<Manifest>("workspace:manifest");
        if (!seed) throw new HttpError(409, "workspace_branch_seed_missing");
        await this.publishManifest(seed);
        await this.storage.delete("workspace:seed-pending");
      }

      const readEvent = `checkpoint-read:${randomToken()}`;
      const funded = await this.lease.current();
      if (!funded) throw new HttpError(500, "workspace_lease_missing");
      await this.lease.require(funded, readEvent, "r2_operation", "class_b");
      const object = await this.context.env.WORKSPACES.get(
        `${await this.prefix()}/manifest.json`,
      );
      await this.lease.observe(funded, readEvent, "r2_operation", "class_b", 1);
      if (object) {
        const manifest = await object.json<Manifest>();
        if (
          manifest.format_version !== 1 ||
          !/^[0-9a-f]{64}$/.test(manifest.sha256)
        )
          throw new HttpError(500, "workspace_manifest_invalid");
        const archiveEvent = `checkpoint-archive-read:${randomToken()}`;
        await this.lease.require(
          funded,
          archiveEvent,
          "r2_operation",
          "class_b",
        );
        const archive = await this.context.env.WORKSPACES.get(
          manifest.object_key,
        );
        await this.lease.observe(
          funded,
          archiveEvent,
          "r2_operation",
          "class_b",
          1,
        );
        if (!archive || archive.size !== manifest.stats.archive_bytes)
          throw new HttpError(500, "workspace_snapshot_missing");
        this.check(
          await this.request(
            "/v1/restore",
            "POST",
            archive.body,
            {
              "Content-Type": "application/zstd",
              "X-Snapshot-Sha256": manifest.sha256,
            },
            120000,
          ),
        );
        await this.storage.put("workspace:manifest", manifest);
        emit("session.restored", this.provenance(manifest));
      }
      await this.storage.put({ "workspace:boot": boot, "workspace:tools": 0 });
    }
    await this.storage.delete("workspace:startup-pending");
    await this.resumeVersionRestore();
    const alarm = await this.storage.getAlarm();
    if (!alarm || alarm > Date.now() + 60000)
      await this.storage.setAlarm(Date.now() + 60000);
  }
  async bash(operation: string, args: Value): Promise<Value> {
    return this.operate((workspace) => workspace.bashLocked(operation, args));
  }
  private async bashLocked(operation: string, args: Value): Promise<Value> {
    if (this.context.signal?.aborted)
      throw new DOMException("Tool execution was cancelled", "AbortError");
    if (!operation) throw new HttpError(500, "tool_operation_identity_missing");
    await this.ready();
    const execution = await sha256hex(operation),
      key = `workspace:dispatch:${execution}`;
    const boot = await this.storage.get<string>("workspace:boot");
    const previous = await this.storage.get<string>(key);
    const argumentsKey = `workspace:dispatch-arguments:${execution}`,
      argumentsHash = await sha256hex(canonicalJson(args));
    const priorArguments = await this.storage.get<string>(argumentsKey);
    if (priorArguments && priorArguments !== argumentsHash)
      throw new HttpError(
        409,
        "tool_operation_conflict",
        "The existing tool operation has different arguments",
      );
    if (previous && previous !== boot)
      throw new HttpError(
        409,
        "tool_outcome_unknown",
        "Workspace restarted after dispatch; command was not replayed",
      );
    if (this.context.signal?.aborted)
      throw new DOMException("Tool execution was cancelled", "AbortError");
    let cancellation: Promise<void> | undefined;
    const cancel = (): void => {
      cancellation ??= this.cancelBash(execution);
    };
    this.context.signal?.addEventListener("abort", cancel, { once: true });
    try {
      let response: Response | undefined;
      const timeout = (args.timeout_ms ?? 30000) + 10000;
      if (!previous) {
        await this.storage.put({ [key]: boot, [argumentsKey]: argumentsHash });
        try {
          response = await this.jsonRequest(
            "/v1/exec",
            { ...args, id: execution },
            timeout,
          );
        } catch {
          /* The daemon owns the process; recover the original execution. */
        }
      }
      if (!response || response.status === 409 || previous) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          response = await this.request(`/v1/exec/${execution}`);
          if (response.status !== 202) break;
          await wait(250);
        }
        if (!response || response.status !== 200)
          throw new HttpError(
            409,
            "tool_outcome_unknown",
            "Dispatch was recorded but its daemon result is unavailable; command was not replayed",
          );
      }
      const result = await this.check(response).json<Value>();
      const count =
        ((await this.storage.get<number>("workspace:tools")) ?? 0) +
        (previous ? 0 : 1);
      await this.storage.put("workspace:tools", count);
      const status = await this.check(await this.request("/v1/status")).json<{
        dirty_bytes: number;
      }>();
      if (count >= 8 || status.dirty_bytes >= 64 * 1024 * 1024) {
        try {
          result.checkpoint = (await this.checkpoint()).stats;
        } catch (error) {
          result.checkpoint_pending = true;
          result.checkpoint_error =
            error instanceof Error ? error.message : String(error);
        }
      }
      return result;
    } finally {
      this.context.signal?.removeEventListener("abort", cancel);
      if (cancellation) await cancellation;
    }
  }
  private async cancelBash(execution: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const response = await this.request(`/v1/exec/${execution}`, "DELETE");
        if (response.status === 204) return;
        const result = await this.request(`/v1/exec/${execution}`);
        if (result.status === 200) return;
      } catch (error) {
        if (attempt === 19) throw error;
      }
      await wait(100);
    }
  }
  private async limits(): Promise<{ bytes: number; versions: number }> {
    const { tier } = await accountEntitlement(
      this.context.env,
      this.context.owner,
    );
    return {
      free: { bytes: 256 * 1024 * 1024, versions: 100 },
      go: { bytes: 1024 * 1024 * 1024, versions: 1000 },
      plus: { bytes: 10 * 1024 * 1024 * 1024, versions: 5000 },
      pro: { bytes: 100 * 1024 * 1024 * 1024, versions: 50000 },
    }[tier];
  }
  async checkpoint(force = false): Promise<Manifest> {
    return this.operate((workspace) => workspace.checkpointLocked(force));
  }
  private async checkpointLocked(force = false): Promise<Manifest> {
    const previous = await this.storage.get<Manifest>("workspace:manifest");
    const status = await this.check(await this.request("/v1/status")).json<{
      dirty_bytes: number;
    }>();
    if (!force && status.dirty_bytes === 0 && previous) return previous;
    const response = this.check(
      await this.request("/v1/snapshot", "GET", undefined, undefined, 120000),
    );
    const h = response.headers,
      digest = h.get("X-Snapshot-Sha256") ?? "";
    const stats: Stats = {
      archive_bytes: Number(h.get("X-Snapshot-Archive-Bytes")),
      logical_bytes: Number(h.get("X-Snapshot-Logical-Bytes")),
      entries: Number(h.get("X-Snapshot-Entries")),
      r2_write_operations: 2,
    };
    if (
      h.get("X-Snapshot-Format-Version") !== "1" ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !Number.isSafeInteger(stats.archive_bytes) ||
      stats.archive_bytes <= 0 ||
      stats.archive_bytes > 256 * 1024 * 1024 ||
      !response.body
    )
      throw new HttpError(502, "workspace_snapshot_invalid");
    const { env, owner, sessionId } = this.context,
      limit = await this.limits(),
      lease = await this.lease.current();
    if (!lease) throw new HttpError(500, "workspace_lease_missing");
    const objectKey = `workspace-blobs/${await sha256hex(owner)}/1/${digest}/${crypto.randomUUID()}.tar.zst`;
    const existing = await env.DB.prepare(
      "SELECT object_key FROM workspace_blobs WHERE account_id=? AND sha256=? AND archive_bytes=? AND kind='workspace' AND status='ready' LIMIT 1",
    )
      .bind(owner, digest, stats.archive_bytes)
      .first<{ object_key: string }>();
    const key = existing?.object_key ?? objectKey;
    if (!existing) {
      const admitted = await env.DB.prepare(
        "INSERT INTO workspace_blobs(object_key,account_id,sha256,format_version,generation,archive_bytes,logical_bytes,entries,status,lease_until_ms,kind,content_type) SELECT ?,?,?,1,0,?,?,?,'uploading',?,'workspace','application/zstd' WHERE (SELECT COALESCE(SUM(bytes),0) FROM (SELECT MAX(bytes) AS bytes FROM space_storage_capacity WHERE account_id=? GROUP BY object_key))+?<=? ON CONFLICT(object_key) DO NOTHING RETURNING object_key",
      )
        .bind(
          key,
          owner,
          digest,
          stats.archive_bytes,
          stats.logical_bytes,
          stats.entries,
          Date.now() + 86400000,
          owner,
          stats.archive_bytes,
          limit.bytes,
        )
        .first();
      if (
        !admitted &&
        !(await env.DB.prepare(
          "SELECT object_key FROM workspace_blobs WHERE object_key=? AND account_id=? AND status='uploading'",
        )
          .bind(key, owner)
          .first())
      )
        throw new HttpError(409, "space_quota_exceeded");
      const event = `checkpoint:${randomToken()}`;
      await this.lease.require(lease, event, "r2_operation", "class_a");
      const checksum = Uint8Array.from(digest.match(/../g)!, (byte) =>
        parseInt(byte, 16),
      );
      const uploaded = await env.WORKSPACES.put(key, response.body, {
        sha256: checksum,
      });
      await this.lease.observe(lease, event, "r2_operation", "class_a", 1);
      if (!uploaded || uploaded.size !== stats.archive_bytes)
        throw new HttpError(502, "workspace_snapshot_upload_rejected");
      await registerStorageObject(
        env,
        owner,
        null,
        key,
        uploaded.size,
        uploaded.uploaded.getTime(),
      );
      await env.DB.prepare(
        "UPDATE workspace_blobs SET status='ready',lease_until_ms=? WHERE object_key=? AND account_id=? AND status='uploading'",
      )
        .bind(Date.now() + 86400000, key, owner)
        .run();
    } else await response.body.cancel();
    const generation =
      Math.max(
        previous?.generation ?? 0,
        (await this.storage.get<number>("workspace:generation")) ?? 0,
      ) + 1;
    await this.storage.put("workspace:generation", generation);
    const manifest: Manifest = {
      format_version: 1,
      object_key: key,
      sha256: digest,
      stats,
      generation,
      created_at_ms: Date.now(),
    };
    await this.publishManifest(manifest);
    this.check(
      await this.jsonRequest("/v1/checkpoint-ack", { sha256: digest }),
    );
    return manifest;
  }
  private provenance(manifest: Manifest): Value {
    return {
      ...checkpointProvenance(this.context.sessionId, this.context.runId, {
        sha256: manifest.sha256,
        generation: manifest.generation,
        archive_bytes: manifest.stats.archive_bytes,
      }),
      build_id: validatedBuildId(this.context.env.BUILD_ID),
    };
  }
  private async publishManifest(manifest: Manifest): Promise<void> {
    const { env, owner, sessionId } = this.context,
      key = manifest.object_key,
      lease = await this.lease.current(),
      previous = await this.storage.get<Manifest>("workspace:manifest");
    if (!lease) throw new HttpError(500, "workspace_lease_missing");
    await env.DB.prepare(
      "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) VALUES(?,'session-current',?,?,?) ON CONFLICT(account_id,kind,ref_id) DO UPDATE SET object_key=excluded.object_key",
    )
      .bind(
        owner,
        `${sessionId}:${manifest.object_key}`,
        sessionId,
        manifest.object_key,
      )
      .run();
    const manifestKey = `${await this.prefix()}/manifest.json`,
      manifestText = JSON.stringify(manifest),
      manifestEvent = `checkpoint-manifest:${randomToken()}`;
    await this.lease.require(lease, manifestEvent, "r2_operation", "class_a");
    await env.WORKSPACES.put(manifestKey, manifestText);
    await this.lease.observe(
      lease,
      manifestEvent,
      "r2_operation",
      "class_a",
      1,
    );
    await registerStorageObject(
      env,
      owner,
      sessionId,
      `${manifestKey}@${manifest.generation}`,
      new TextEncoder().encode(manifestText).length,
      manifest.created_at_ms,
    );
    if (previous && previous.generation !== manifest.generation)
      await removeStorageObject(
        env,
        `${manifestKey}@${previous.generation}`,
        manifest.created_at_ms,
      );
    await this.storage.put({
      "workspace:manifest": manifest,
      "workspace:generation": manifest.generation,
      "workspace:tools": 0,
    });
    await env.DB.prepare(
      "DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='session-current' AND session_id=? AND object_key!=?",
    )
      .bind(owner, sessionId, manifest.object_key)
      .run();
    emit("workspace.checkpoint", this.provenance(manifest));
  }
  async versions(after: string | undefined, limit: number): Promise<Value> {
    const { env, owner } = this.context;
    let query = "SELECT * FROM workspace_versions WHERE account_id=?",
      args: (string | number)[] = [owner];
    if (after) {
      const cursor = await env.DB.prepare(
        "SELECT created_at_ms,id FROM workspace_versions WHERE account_id=? AND id=?",
      )
        .bind(owner, after)
        .first<{ created_at_ms: number; id: string }>();
      if (!cursor) throw new HttpError(400, "invalid_cursor");
      query += " AND (created_at_ms<? OR (created_at_ms=? AND id<?))";
      args.push(cursor.created_at_ms, cursor.created_at_ms, cursor.id);
    }
    const rows = (
      await env.DB.prepare(
        query + " ORDER BY created_at_ms DESC,id DESC LIMIT ?",
      )
        .bind(...args, limit + 1)
        .all<Value>()
    ).results;
    const data = rows.slice(0, limit).map((row) => ({
      id: row.id,
      name: row.name,
      created_at_ms: row.created_at_ms,
      size_bytes: row.archive_bytes,
      sha256: row.sha256,
    }));
    return {
      versions: data,
      has_more: rows.length > limit,
      next_cursor: rows.length > limit ? data.at(-1)?.id : null,
    };
  }
  private publicVersion(row: Value): Value {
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
  async commit(operation: string, name: string): Promise<Value> {
    return this.operate((workspace) => workspace.commitLocked(operation, name));
  }
  private async commitLocked(operation: string, name: string): Promise<Value> {
    if (!operation) throw new HttpError(500, "tool_operation_identity_missing");
    const { env, owner, sessionId } = this.context;
    const existing = await env.DB.prepare(
      "SELECT * FROM workspace_versions WHERE account_id=? AND session_id=? AND operation_id=?",
    )
      .bind(owner, sessionId, operation)
      .first<Value>();
    if (existing) {
      if (existing.name !== name)
        throw new HttpError(409, "workspace_operation_conflict");
      await env.DB.prepare(
        "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) SELECT ?,'version',?,?,? WHERE EXISTS(SELECT 1 FROM workspace_blobs WHERE object_key=? AND account_id=? AND status='ready') ON CONFLICT DO NOTHING",
      )
        .bind(
          owner,
          existing.id,
          sessionId,
          existing.object_key,
          existing.object_key,
          owner,
        )
        .run();
      return this.publicVersion(existing);
    }
    await this.ready();
    const manifest = await this.checkpoint(),
      limits = await this.limits(),
      version = id("wsv");
    const row = await env.DB.prepare(
      "INSERT INTO workspace_versions(id,account_id,session_id,operation_id,name,object_key,sha256,format_version,generation,archive_bytes,logical_bytes,entries,created_at_ms) SELECT ?,?,?,?,?,?,?,1,?,?,?,?,? WHERE (SELECT COUNT(*) FROM workspace_versions WHERE account_id=?)<? ON CONFLICT(account_id,session_id,operation_id) DO NOTHING RETURNING *",
    )
      .bind(
        version,
        owner,
        sessionId,
        operation,
        name,
        manifest.object_key,
        manifest.sha256,
        manifest.generation,
        manifest.stats.archive_bytes,
        manifest.stats.logical_bytes,
        manifest.stats.entries,
        Date.now(),
        owner,
        limits.versions,
      )
      .first<Value>();
    if (!row) throw new HttpError(409, "space_quota_exceeded");
    await env.DB.prepare(
      "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) VALUES(?,'version',?,?,?) ON CONFLICT DO NOTHING",
    )
      .bind(owner, row.id, sessionId, manifest.object_key)
      .run();
    return this.publicVersion(row);
  }
  async restoreVersion(operation: string, version: string): Promise<Value> {
    return this.operate((workspace) =>
      workspace.restoreVersionLocked(operation, version),
    );
  }
  private async restoreVersionLocked(
    operation: string,
    version: string,
  ): Promise<Value> {
    if (!operation) throw new HttpError(500, "tool_operation_identity_missing");
    const resultKey = `workspace:restore-result:${await sha256hex(operation)}`;
    const existing = await this.storage.get<Value>(resultKey);
    if (existing) {
      if (existing.restored?.id !== version)
        throw new HttpError(409, "workspace_operation_conflict");
      return existing;
    }
    const { env, owner, sessionId } = this.context,
      row = await env.DB.prepare(
        "SELECT * FROM workspace_versions WHERE account_id=? AND id=?",
      )
        .bind(owner, version)
        .first<Value>();
    if (!row) throw new HttpError(404, "workspace_version_not_found");
    await this.ready();
    const resumed = await this.storage.get<Value>(resultKey);
    if (resumed) return resumed;
    const safety = await this.commit(
      `restore:${operation}:before`,
      "Before workspace restore",
    );
    const previous = await this.storage.get<Manifest>("workspace:manifest");
    const generation =
      Math.max(
        previous?.generation ?? 0,
        (await this.storage.get<number>("workspace:generation")) ?? 0,
      ) + 1;
    const manifest: Manifest = {
      format_version: row.format_version,
      object_key: row.object_key,
      sha256: row.sha256,
      generation,
      created_at_ms: Date.now(),
      stats: {
        archive_bytes: row.archive_bytes,
        logical_bytes: row.logical_bytes,
        entries: row.entries,
        r2_write_operations: 1,
      },
    };
    await env.DB.prepare(
      "INSERT INTO workspace_blobs(object_key,account_id,sha256,format_version,generation,archive_bytes,logical_bytes,entries,status,lease_until_ms,kind,content_type) VALUES(?,?,?,?,0,?,?,?,'ready',?,'workspace','application/zstd') ON CONFLICT(object_key) DO NOTHING",
    )
      .bind(
        row.object_key,
        owner,
        row.sha256,
        row.format_version,
        row.archive_bytes,
        row.logical_bytes,
        row.entries,
        Date.now() + 86400000,
      )
      .run();
    await env.DB.prepare(
      "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) VALUES(?,'session-current',?,?,?) ON CONFLICT DO NOTHING",
    )
      .bind(owner, `${sessionId}:${row.object_key}`, sessionId, row.object_key)
      .run();
    await this.storage.put({
      "workspace:generation": generation,
      "workspace:version-restore": {
        operation,
        version_id: version,
        safety_version_id: safety.id,
        manifest,
      },
    });
    await this.resumeVersionRestore();
    return this.storage.get<Value>(resultKey);
  }
  private async resumeVersionRestore(): Promise<void> {
    const intent = await this.storage.get<Value>("workspace:version-restore");
    if (!intent) return;
    const resultKey = `workspace:restore-result:${await sha256hex(intent.operation)}`;
    if (await this.storage.get(resultKey)) {
      await this.storage.delete("workspace:version-restore");
      return;
    }
    const { env, owner } = this.context,
      row = await env.DB.prepare(
        "SELECT * FROM workspace_versions WHERE account_id=? AND id=?",
      )
        .bind(owner, intent.version_id)
        .first<Value>();
    if (
      !row ||
      row.object_key !== intent.manifest.object_key ||
      row.sha256 !== intent.manifest.sha256
    )
      throw new HttpError(409, "invalid_workspace_restore_intent");
    const lease = await this.lease.current();
    if (!lease) throw new HttpError(500, "workspace_lease_missing");
    const event = `restore-read:${randomToken()}`;
    await this.lease.require(lease, event, "r2_operation", "class_b");
    const archive = await env.WORKSPACES.get(row.object_key);
    await this.lease.observe(lease, event, "r2_operation", "class_b", 1);
    if (!archive || archive.size !== row.archive_bytes)
      throw new HttpError(500, "workspace_restore_snapshot_missing");
    this.check(
      await this.request(
        "/v1/restore",
        "POST",
        archive.body,
        { "Content-Type": "application/zstd", "X-Snapshot-Sha256": row.sha256 },
        120000,
      ),
    );
    await this.publishManifest(intent.manifest);
    await this.storage.put(resultKey, {
      restored: this.publicVersion(row),
      safety_version_id: intent.safety_version_id,
    });
    await this.storage.delete("workspace:version-restore");
    emit("workspace.restored", this.provenance(intent.manifest));
  }
  async snapshotMetadata(): Promise<Value | undefined> {
    const manifest = await this.storage.get<Manifest>("workspace:manifest");
    if (!manifest) return;
    return {
      generation: manifest.generation,
      manifest_key: `${await this.prefix()}/manifest.json`,
      sha256: manifest.sha256,
      format_version: manifest.format_version,
      created_at_ms: manifest.created_at_ms,
      logical_bytes: manifest.stats.logical_bytes,
      archive_bytes: manifest.stats.archive_bytes,
      entries: manifest.stats.entries,
    };
  }
  async archive(expected?: Value): Promise<Response> {
    const manifest = await this.storage.get<Manifest>("workspace:manifest");
    const unavailable = (): never => {
      throw new HttpError(
        409,
        "workspace_not_ready",
        "The committed workspace checkpoint is not available; retry after checkpoint recovery",
      );
    };
    if (
      !manifest ||
      manifest.format_version !== 1 ||
      manifest.stats.archive_bytes <= 0 ||
      manifest.stats.archive_bytes > 256 * 1024 * 1024 ||
      !/^[0-9a-f]{64}$/.test(manifest.sha256)
    )
      return unavailable();
    const metadata = await this.snapshotMetadata();
    if (
      expected &&
      Object.keys(metadata).some((key) => metadata[key] !== expected[key])
    )
      return unavailable();
    const { env, owner, sessionId } = this.context;
    const legacy = `${await this.prefix()}/snapshots/${manifest.sha256}/`,
      ownerHash = await sha256hex(owner);
    if (
      manifest.object_key.startsWith(
        `workspace-blobs/${ownerHash}/1/${manifest.sha256}/`,
      ) ||
      manifest.object_key.startsWith(
        `space-versions/${ownerHash}/${manifest.sha256}/`,
      )
    ) {
      const blob = await env.DB.prepare(
        "SELECT object_key FROM workspace_blobs WHERE object_key=? AND account_id=? AND status='ready' AND sha256=? AND archive_bytes=? AND logical_bytes=? AND entries=?",
      )
        .bind(
          manifest.object_key,
          owner,
          manifest.sha256,
          manifest.stats.archive_bytes,
          manifest.stats.logical_bytes,
          manifest.stats.entries,
        )
        .first();
      if (!blob) return unavailable();
    } else if (
      !manifest.object_key.startsWith(legacy) ||
      !/^[0-9a-f-]{36}\.tar\.zst$/.test(
        manifest.object_key.slice(legacy.length),
      )
    )
      return unavailable();
    return downloadWorkspaceArchive(
      env,
      owner,
      {
        id: sessionId,
        session_id: sessionId,
        object_key: manifest.object_key,
        sha256: manifest.sha256,
        format_version: manifest.format_version,
        generation: manifest.generation,
        archive_bytes: manifest.stats.archive_bytes,
        logical_bytes: manifest.stats.logical_bytes,
        entries: manifest.stats.entries,
      },
      "workspace.download",
      `workspace:${sessionId}:${manifest.sha256}`,
      "workspace_not_ready",
    );
  }
  private async sharedBranchManifest(manifest: Manifest): Promise<Manifest> {
    const { env, owner, sessionId } = this.context;
    const intentKey = `workspace:branch-promotion:${await sha256hex(manifest.object_key)}`;
    let intent = await this.storage.get<BranchPromotion>(intentKey);
    const ready = await env.DB.prepare(
      "SELECT object_key,logical_bytes,entries FROM workspace_blobs WHERE account_id=? AND kind='workspace' AND format_version=1 AND sha256=? AND archive_bytes=? AND status='ready' LIMIT 1",
    )
      .bind(owner, manifest.sha256, manifest.stats.archive_bytes)
      .first<{ object_key: string; logical_bytes: number; entries: number }>();
    if (ready) {
      if (
        ready.logical_bytes !== manifest.stats.logical_bytes ||
        ready.entries !== manifest.stats.entries
      )
        throw new HttpError(409, "workspace_blob_identity_conflict");
      if (intent?.key === ready.object_key && intent.phase === "known")
        await finishRun(env, intent.hold);
      return { ...manifest, object_key: ready.object_key };
    }
    const legacy = `${await this.prefix()}/snapshots/${manifest.sha256}/`,
      ownerHash = await sha256hex(owner);
    if (
      !manifest.object_key.startsWith(legacy) &&
      !manifest.object_key.startsWith(
        `workspace-blobs/${ownerHash}/1/${manifest.sha256}/`,
      ) &&
      !manifest.object_key.startsWith(
        `space-versions/${ownerHash}/${manifest.sha256}/`,
      )
    )
      throw new HttpError(409, "invalid_workspace_branch_seed");
    if (!intent) {
      const pricing = JSON.parse(env.RESOURCE_PRICING_JSON),
        cost = (unit: string) => {
          const rate = pricing.tariffs.find(
            (value: Value) =>
              value.resource === "r2_operation" && value.unit === unit,
          );
          if (!rate) throw new HttpError(503, "resource_tariff_missing");
          return (
            (BigInt(rate.microusd_numerator) +
              BigInt(rate.quantity_denominator) -
              1n) /
            BigInt(rate.quantity_denominator)
          );
        };
      const operation = `branch-promote:${await sha256hex(`${owner}:${sessionId}:${manifest.object_key}`)}`;
      const hold = await reserveAccountResources(
        env,
        owner,
        operation,
        (cost("class_a") + 2n * cost("class_b")).toString(),
      );
      intent = {
        key: `workspace-blobs/${ownerHash}/1/${manifest.sha256}/${crypto.randomUUID()}.tar.zst`,
        hold,
        phase: "prepared",
      };
      await this.storage.put(intentKey, intent);
    }
    const key = intent.key;
    if (intent.phase === "dispatched") {
      await requireResource(
        env,
        intent.hold,
        "promotion.recover",
        "r2_operation",
        "class_b",
      );
      const object = await env.WORKSPACES.head(key);
      await recordResource(
        env,
        intent.hold,
        "promotion.recover",
        "r2_operation",
        "class_b",
        1,
      );
      if (!object || object.size !== manifest.stats.archive_bytes)
        throw new HttpError(
          409,
          "workspace_branch_seed_pending",
          "Archive promotion outcome is not yet known; the source checkpoint remains unchanged",
        );
      intent.uploaded_at_ms = object.uploaded.getTime();
      intent.phase = "received";
      await this.storage.put(intentKey, intent);
    } else if (intent.phase === "prepared") {
      const limits = await this.limits();
      const admitted = await env.DB.prepare(
        "INSERT INTO workspace_blobs(object_key,account_id,sha256,format_version,generation,archive_bytes,logical_bytes,entries,status,lease_until_ms,kind,content_type) SELECT ?,?,?,1,0,?,?,?,'uploading',?,'workspace','application/zstd' WHERE (SELECT COALESCE(SUM(bytes),0) FROM (SELECT MAX(bytes) AS bytes FROM space_storage_capacity WHERE account_id=? GROUP BY object_key))+?<=? ON CONFLICT(object_key) DO NOTHING RETURNING object_key",
      )
        .bind(
          key,
          owner,
          manifest.sha256,
          manifest.stats.archive_bytes,
          manifest.stats.logical_bytes,
          manifest.stats.entries,
          Date.now() + 86400000,
          owner,
          manifest.stats.archive_bytes,
          limits.bytes,
        )
        .first();
      if (
        !admitted &&
        !(await env.DB.prepare(
          "SELECT object_key FROM workspace_blobs WHERE object_key=? AND status='uploading' AND account_id=?",
        )
          .bind(key, owner)
          .first())
      )
        throw new HttpError(409, "space_quota_exceeded");
      await requireResource(
        env,
        intent.hold,
        "promotion.get",
        "r2_operation",
        "class_b",
      );
      const source = await env.WORKSPACES.get(manifest.object_key);
      await recordResource(
        env,
        intent.hold,
        "promotion.get",
        "r2_operation",
        "class_b",
        1,
      );
      if (!source || source.size !== manifest.stats.archive_bytes)
        throw new HttpError(409, "workspace_branch_seed_unavailable");
      await requireResource(
        env,
        intent.hold,
        "promotion.put",
        "r2_operation",
        "class_a",
      );
      intent.phase = "dispatched";
      await this.storage.put(intentKey, intent);
      const checksum = Uint8Array.from(manifest.sha256.match(/../g)!, (byte) =>
        parseInt(byte, 16),
      );
      const uploaded = await env.WORKSPACES.put(key, source.body, {
        sha256: checksum,
      });
      if (!uploaded || uploaded.size !== manifest.stats.archive_bytes)
        throw new HttpError(409, "workspace_branch_seed_pending");
      intent.uploaded_at_ms = uploaded.uploaded.getTime();
      intent.phase = "received";
      await this.storage.put(intentKey, intent);
    }
    if (intent.phase === "received")
      await recordResource(
        env,
        intent.hold,
        "promotion.put",
        "r2_operation",
        "class_a",
        1,
      );
    await registerStorageObject(
      env,
      owner,
      null,
      key,
      manifest.stats.archive_bytes,
      intent.uploaded_at_ms ?? Date.now(),
    );
    await env.DB.prepare(
      "UPDATE workspace_blobs SET status='ready',lease_until_ms=? WHERE object_key=? AND account_id=? AND status='uploading'",
    )
      .bind(Date.now() + 86400000, key, owner)
      .run();
    intent.phase = "known";
    await this.storage.put(intentKey, intent);
    await finishRun(env, intent.hold);
    return { ...manifest, object_key: key };
  }
  async exportBranch(): Promise<Value | undefined> {
    return this.operate((workspace) => workspace.exportBranchLocked());
  }
  private async exportBranchLocked(): Promise<Value | undefined> {
    if (this.container.running) {
      await this.ready();
      await this.checkpoint();
    }
    const sourceManifest =
      await this.storage.get<Manifest>("workspace:manifest");
    if (!sourceManifest) return;
    const manifest = await this.sharedBranchManifest(sourceManifest);
    const { env, owner, sessionId, responseId } = this.context;
    const blob = await env.DB.prepare(
      "SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND status='ready' AND sha256=? AND archive_bytes=?",
    )
      .bind(
        owner,
        manifest.object_key,
        manifest.sha256,
        manifest.stats.archive_bytes,
      )
      .first();
    if (!blob)
      throw new HttpError(
        409,
        "workspace_branch_seed_unavailable",
        "The persisted workspace archive has not been promoted to shared ownership",
      );
    if (responseId)
      await env.DB.prepare(
        "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) VALUES(?,'response',?,?,?) ON CONFLICT DO NOTHING",
      )
        .bind(owner, responseId, sessionId, manifest.object_key)
        .run();
    const transfer = id("fork"),
      expires = Date.now() + 10 * 60 * 1000;
    await env.DB.prepare(
      "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key,lease_until_ms) VALUES(?,'fork-transfer',?,?,?,?)",
    )
      .bind(owner, transfer, sessionId, manifest.object_key, expires)
      .run();
    return {
      owner_id: owner,
      source_session: sessionId,
      manifest,
      transfer_id: transfer,
      expires_at_ms: expires,
    };
  }
  async importBranch(seed: Value): Promise<void> {
    return this.operate((workspace) => workspace.importBranchLocked(seed));
  }
  private async importBranchLocked(seed: Value): Promise<void> {
    const { env, owner, sessionId } = this.context,
      manifest = seed?.manifest as Manifest;
    if (
      seed?.owner_id !== owner ||
      !manifest ||
      manifest.format_version !== 1 ||
      !/^[0-9a-f]{64}$/.test(manifest.sha256)
    )
      throw new HttpError(409, "invalid_workspace_branch_seed");
    const blob = await env.DB.prepare(
      "SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND status='ready' AND sha256=? AND archive_bytes=? AND logical_bytes=? AND entries=?",
    )
      .bind(
        owner,
        manifest.object_key,
        manifest.sha256,
        manifest.stats.archive_bytes,
        manifest.stats.logical_bytes,
        manifest.stats.entries,
      )
      .first();
    if (!blob) throw new HttpError(409, "workspace_branch_seed_unavailable");
    const previous = await this.storage.get<Manifest>("workspace:manifest");
    if (previous && previous.object_key !== manifest.object_key)
      throw new HttpError(409, "workspace_branch_seed_conflict");
    await env.DB.prepare(
      "INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key) VALUES(?,'session-current',?,?,?) ON CONFLICT DO NOTHING",
    )
      .bind(
        owner,
        `${sessionId}:${manifest.object_key}`,
        sessionId,
        manifest.object_key,
      )
      .run();
    await this.storage.put({
      "workspace:manifest": manifest,
      "workspace:generation": manifest.generation,
      "workspace:seed-pending": true,
    });
    if (seed.transfer_id)
      await env.DB.prepare(
        "DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='fork-transfer' AND ref_id=? AND object_key=?",
      )
        .bind(owner, seed.transfer_id, manifest.object_key)
        .run();
  }
  async release(): Promise<void> {
    return this.operate((workspace) => workspace.releaseLocked());
  }
  private async releaseLocked(): Promise<void> {
    const publications = await this.storage.get<unknown[]>(
      "workspace:python-publication-pending",
    );
    if (publications?.length)
      throw new HttpError(
        409,
        "code_publication_pending",
        "Code artifacts must be published before releasing the workspace",
      );
    let intent = await this.storage.get<Value>("workspace:release-intent");
    if (!intent && !this.container.running) return;
    if (!intent) {
      const manifest = await this.checkpoint(),
        clock = await this.storage.get<Value>("workspace:container-clock"),
        lease = await this.lease.current();
      intent = {
        id: randomToken(),
        checkpoint: manifest.stats,
        clock: clock ?? { quantity: 0, since_ms: 0 },
        lease_id: lease?.id ?? null,
        destroyed_at_ms: null,
        outcome: null,
        startup_pending: false,
      };
      await this.storage.put("workspace:release-intent", intent);
    }
    if (
      intent.destroyed_at_ms === undefined ||
      intent.destroyed_at_ms === null
    ) {
      if (!this.container.running)
        throw new HttpError(
          409,
          "tool_outcome_unknown",
          "Workspace release has no retained destruction acknowledgement",
        );
      await this.container.destroy();
      intent.destroyed_at_ms = Date.now();
      await this.storage.put("workspace:release-intent", intent);
    }
    if (intent.clock?.quantity)
      await this.storage.put("workspace:container-clock", intent.clock);
    await this.lease.finishClock(intent.destroyed_at_ms);
    await this.lease.release();
    intent.outcome = {
      checkpoint: intent.checkpoint,
      accounting_pending: false,
    };
    await this.storage.put("workspace:release-intent", intent);
    await this.storage.delete("workspace:release-intent");
    const manifest = await this.storage.get<Manifest>("workspace:manifest");
    if (manifest) emit("session.archived", this.provenance(manifest));
  }
  async alarm(): Promise<void> {
    return this.operate((workspace) => workspace.alarmLocked());
  }
  private async alarmLocked(): Promise<void> {
    if (!this.container.running) return;
    const lease = await this.lease.current();
    if (!lease || lease.expires_ms - Date.now() <= 120000) {
      await this.release();
      return;
    }
    await this.lease.finishClock();
    await this.lease.startClock();
    await this.storage.setAlarm(Date.now() + 60000);
  }
}

export async function workspaceArchive(
  context: ToolContext,
  expected?: Value,
): Promise<Response> {
  return new WorkspaceRuntime(context).archive(expected);
}
