import { nodePlatform } from "./node-platform.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const root = path.resolve(".");
const image = process.env.MAGENTS_DAEMON_IMAGE;
function docker(...args) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
class MemoryStorage {
  values = new Map();
  alarm = null;
  async get(key) {
    if (Array.isArray(key))
      return new Map(
        key
          .filter((item) => this.values.has(item))
          .map((item) => [item, this.values.get(item)]),
      );
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "string") this.values.set(key, structuredClone(value));
    else
      for (const [name, item] of Object.entries(key))
        this.values.set(name, structuredClone(item));
  }
  async delete(key) {
    if (key === this.failDelete) {
      this.failDelete = undefined;
      throw new Error("Injected post-settlement cleanup interruption");
    }
    for (const item of Array.isArray(key) ? key : [key])
      this.values.delete(item);
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(value) {
    this.alarm = value;
  }
}
class DockerContainer {
  running = false;
  containerId;
  port;
  generation = 0;
  constructor(directory) {
    this.directory = directory;
  }
  start(options) {
    const args = ["run", "--detach", "--init", "--publish", "127.0.0.1::8080"];
    for (const [key, value] of Object.entries(options.env))
      args.push("--env", `${key}=${value}`);
    args.push("--env", "MAGENTS_STATE_DIR=/var/lib/magents");
    if (process.env.MAGENTS_DAEMON_BINARY)
      args.push(
        "--mount",
        `type=bind,src=${path.resolve(process.env.MAGENTS_DAEMON_BINARY)},dst=/usr/local/bin/workspace-daemon,readonly`,
        "--entrypoint",
        "/usr/local/bin/workspace-daemon",
      );
    args.push(image);
    this.containerId = docker(...args);
    this.port = Number(
      docker("port", this.containerId, "8080/tcp").split(":").at(-1),
    );
    this.running = true;
  }
  getTcpPort() {
    return {
      fetch: async (request) => {
        const url = new URL(request.url);
        url.protocol = "http:";
        url.hostname = "127.0.0.1";
        url.port = String(this.port);
        return fetch(
          new Request(url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            signal: request.signal,
            duplex: "half",
          }),
        );
      },
    };
  }
  async setInactivityTimeout() {}
  async destroy() {
    if (this.containerId) docker("rm", "--force", this.containerId);
    this.containerId = undefined;
    this.running = false;
  }
}
async function migrations(db) {
  for (const name of (await readdir("migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const source = await readFile(path.join("migrations", name), "utf8");
    const parsed = spawnSync(
      "python3",
      [
        "-c",
        'import sys,sqlite3,json\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))',
      ],
      { input: source, encoding: "utf8" },
    );
    assert.equal(parsed.status, 0, parsed.stderr);
    await db.batch(
      JSON.parse(parsed.stdout).map((statement) => db.prepare(statement)),
    );
  }
}

test(
  "native TS workspace against real daemon: Bash, saved version, restore, restart, and funded clocks",
  { skip: !image, timeout: 180000 },
  async (t) => {
    await mkdir(".temp/worker-typescript", { recursive: true });
    const directory = await mkdtemp(
      path.join(root, ".temp/worker-typescript/workspace-"),
    );
    const previous = {
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
    };
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = directory;
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    await build({
      entryPoints: ["apps/worker/src/tools.ts"],
      outfile: path.join(directory, "tools.js"),
      bundle: true,
      format: "esm",
      platform: "neutral",
      plugins: [nodePlatform],
    });
    const { WorkspaceRuntime, executeTool } = await import(
      path.join(directory, "tools.js")
    );
    const NativeRequest = globalThis.Request;
    globalThis.Request = class extends NativeRequest {
      constructor(input, init) {
        super(
          input,
          init?.body instanceof ReadableStream
            ? { ...init, duplex: "half" }
            : init,
        );
      }
    };
    t.after(() => {
      globalThis.Request = NativeRequest;
    });
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default {fetch(){return new Response("ok")}}',
        compatibilityDate: "2026-10-23",
        d1Databases: ["DB"],
        r2Buckets: ["WORKSPACES"],
      }),
    );
    t.after(() => mf.dispose());
    const db = await mf.getD1Database("DB");
    await migrations(db);
    await db
      .prepare(
        "INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('acct_workspace','https://fixture.example.com','workspace',0,0)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent_workspace','acct_workspace','Workspace','{}',0,0)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES('sess_workspace','acct_workspace','agent_workspace','local','active','{}','hash',0,0)",
      )
      .run();
    const container = new DockerContainer(directory);
    t.after(() => container.destroy());
    const bucket = await mf.getR2Bucket("WORKSPACES");
    const workspaceBucket = new Proxy(bucket, {
      get(target, key) {
        if (key === "put")
          return async (name, body, options) =>
            target.put(
              name,
              body instanceof ReadableStream
                ? await new Response(body).arrayBuffer()
                : body,
              options,
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const env = {
      DB: db,
      WORKSPACES: workspaceBucket,
      RUN_RESOURCE_RESERVATION_MICROUSD: "20000",
      FREE_GRANT_BUDGET_MICROUSD_PER_DAY: "1000000000",
      RESOURCE_PRICING_JSON: JSON.stringify({
        version: "fixture-v1",
        tariffs: [
          ["container", "wall_ms", 1, 100],
          ["r2_operation", "class_a", 45, 10],
          ["r2_operation", "class_b", 36, 100],
        ].map(([resource, unit, microusd_numerator, quantity_denominator]) => ({
          resource,
          unit,
          microusd_numerator,
          quantity_denominator,
          price_version: "fixture-v1",
        })),
      }),
    };
    const state = { storage: new MemoryStorage(), container };
    const context = {
      env,
      owner: "acct_workspace",
      sessionId: "sess_workspace",
      agent: {
        workspace: true,
        tools: [
          "time",
          "bash",
          "workspace_commit",
          "workspace_restore",
          "workspace_versions",
        ],
      },
      state,
    };
    const workspace = new WorkspaceRuntime(context);
    const first = await workspace.bash("write-first", {
      command: 'printf first > note.txt; printf %s "$(<note.txt)"',
      timeout_ms: 5000,
    });
    assert.equal(first.stdout, "first");
    assert.equal(first.exit_code, 0);
    const cancellation = new AbortController(),
      cancelledWorkspace = new WorkspaceRuntime({
        ...context,
        signal: cancellation.signal,
      });
    const command = cancelledWorkspace.bash("cancel-live", {
      command: "while :; do :; done",
      timeout_ms: 5000,
    });
    const cancelTimer = setTimeout(() => cancellation.abort(), 200);
    let cancelled;
    try {
      cancelled = await command;
    } finally {
      clearTimeout(cancelTimer);
    }
    assert.equal(cancelled.cancelled, true);
    assert.ok(cancelled.duration_ms < 2000);
    const roundContext = {
      ...context,
      responseId: "resp_reused",
      runId: "run_reused",
      round: 0,
    };
    const reused = {
      name: "bash",
      id: "provider_item_reused",
      call_id: "provider_call_reused",
      arguments: JSON.stringify({
        command: 'printf 0 >> rounds.txt; printf %s "$(<rounds.txt)"',
        timeout_ms: 5000,
      }),
    };
    assert.equal(
      JSON.parse((await executeTool(roundContext, reused)).output).stdout,
      "0",
    );
    roundContext.round = 1;
    const nextRound = {
      ...reused,
      arguments: JSON.stringify({
        command: 'printf 1 >> rounds.txt; printf %s "$(<rounds.txt)"',
        timeout_ms: 5000,
      }),
    };
    const secondRound = await executeTool(roundContext, nextRound);
    assert.equal(JSON.parse(secondRound.output).stdout, "01");
    assert.deepEqual(await executeTool(roundContext, nextRound), secondRound);
    await assert.rejects(
      executeTool(roundContext, {
        ...nextRound,
        arguments: JSON.stringify({
          command: "printf WRONG >> rounds.txt",
          timeout_ms: 5000,
        }),
      }),
      (error) => error.code === "tool_operation_conflict",
    );

    const version = await workspace.commit("commit-first", "First");
    assert.equal(version.object, "workspace.version");
    await build({
      entryPoints: ["apps/worker/src/storage/workspace-versions.ts"],
      outfile: path.join(directory, "workspace-versions.js"),
      bundle: true,
      format: "esm",
      platform: "neutral",
      plugins: [nodePlatform],
    });
    const { workspaceVersions } = await import(
      path.join(directory, "workspace-versions.js")
    );
    const listing = await workspaceVersions(
      new Request("https://agents.example.com/v1/space/workspace-versions"),
      env,
      "acct_workspace",
    );
    assert.equal((await listing.json()).data[0].id, version.id);
    const download = await workspaceVersions(
      new Request(
        `https://agents.example.com/v1/space/workspace-versions/${version.id}/content`,
      ),
      env,
      "acct_workspace",
    );
    assert.equal(download.headers.get("X-Snapshot-Sha256"), version.sha256);
    assert.equal(
      (await download.arrayBuffer()).byteLength,
      version.archive_bytes,
    );
    await assert.rejects(
      workspaceVersions(
        new Request("https://agents.example.com/v1/space/workspace-versions", {
          method: "POST",
        }),
        env,
        "acct_workspace",
      ),
      (error) => error.status === 405,
    );
    await assert.rejects(
      workspaceVersions(
        new Request(
          `https://agents.example.com/v1/space/workspace-versions/${version.id}`,
        ),
        env,
        "foreign_owner",
      ),
      (error) => error.status === 404,
    );

    const seed = await workspace.exportBranch();
    await db
      .prepare(
        "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES('sess_child','acct_workspace','agent_workspace','child','active','{}','hash',0,0)",
      )
      .run();
    const childContainer = new DockerContainer(directory);
    t.after(() => childContainer.destroy());
    const child = new WorkspaceRuntime({
      ...context,
      sessionId: "sess_child",
      state: { storage: new MemoryStorage(), container: childContainer },
    });
    await child.importBranch(seed);
    const inherited = await child.bash("read-child", {
      command: 'printf %s "$(<note.txt)"',
      timeout_ms: 5000,
    });
    assert.equal(inherited.stdout, "first");
    await child.bash("write-child", {
      command: "printf child > note.txt",
      timeout_ms: 5000,
    });
    await child.release();

    await workspace.bash("write-second", {
      command: "printf second > note.txt",
      timeout_ms: 5000,
    });
    const metadata = await workspace.snapshotMetadata();
    const archive = await workspace.archive(metadata);
    assert.equal(archive.headers.get("X-Snapshot-Sha256"), version.sha256);
    await archive.arrayBuffer();
    await assert.rejects(
      workspace.archive({ ...metadata, generation: metadata.generation + 1 }),
      (error) => error.code === "workspace_not_ready",
    );
    const restored = await workspace.restoreVersion(
      "restore-first",
      version.id,
    );
    assert.equal(restored.restored.id, version.id);
    assert.ok(restored.safety_version_id);
    const restoredRead = await workspace.bash("read-restored", {
      command: 'printf %s "$(<note.txt)"',
      timeout_ms: 5000,
    });
    assert.equal(restoredRead.stdout, "first");
    const append = await workspace.bash("once-only", {
      command: 'printf x >> count.txt; printf %s "$(<count.txt)"',
      timeout_ms: 5000,
    });
    const replay = await workspace.bash("once-only", {
      command: 'printf x >> count.txt; printf %s "$(<count.txt)"',
      timeout_ms: 5000,
    });
    assert.equal(append.stdout, "x");
    assert.deepEqual(replay, append);
    state.storage.failDelete = "workspace:release-intent";
    await assert.rejects(workspace.release(), /Injected post-settlement/);
    assert.equal(container.running, false);
    await workspace.release();
    assert.equal(container.running, false);
    const restarted = await workspace.bash("read-restarted", {
      command: 'printf %s%s "$(<note.txt)" "$(<count.txt)"',
      timeout_ms: 5000,
    });
    assert.equal(restarted.stdout, "firstx", JSON.stringify(restarted));
    await assert.rejects(
      workspace.bash("once-only", {
        command: 'printf x >> count.txt; printf %s "$(<count.txt)"',
        timeout_ms: 5000,
      }),
      (error) => error.code === "tool_outcome_unknown",
    );
    await workspace.bash("legacy-source", {
      command: "printf legacy > legacy.txt",
      timeout_ms: 5000,
    });
    const legacyArchive = await workspace.request("/v1/snapshot");
    assert.equal(legacyArchive.status, 200);
    const legacySha = legacyArchive.headers.get("X-Snapshot-Sha256"),
      digest = (value) => createHash("sha256").update(value).digest("hex");
    const legacyKey = `workspaces/${digest("acct_workspace")}/${digest("sess_legacy")}/snapshots/${legacySha}/${crypto.randomUUID()}.tar.zst`;
    const legacyBytes = await legacyArchive.arrayBuffer();
    await env.WORKSPACES.put(legacyKey, legacyBytes);
    await db
      .prepare(
        "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES('sess_legacy','acct_workspace','agent_workspace','legacy','active','{}','hash',0,0)",
      )
      .run();
    const legacyStorage = new MemoryStorage(),
      legacyManifest = {
        format_version: 1,
        object_key: legacyKey,
        sha256: legacySha,
        generation: 1,
        created_at_ms: Date.now(),
        stats: {
          archive_bytes: legacyBytes.byteLength,
          logical_bytes: Number(
            legacyArchive.headers.get("X-Snapshot-Logical-Bytes"),
          ),
          entries: Number(legacyArchive.headers.get("X-Snapshot-Entries")),
          r2_write_operations: 0,
        },
      };
    await legacyStorage.put("workspace:manifest", legacyManifest);
    const legacyWorkspace = new WorkspaceRuntime({
      ...context,
      sessionId: "sess_legacy",
      state: { storage: legacyStorage, container: { running: false } },
    });
    const promoted = await legacyWorkspace.exportBranch();
    assert.ok(promoted.manifest.object_key.startsWith("workspace-blobs/"));
    assert.notEqual(promoted.manifest.object_key, legacyKey);
    assert.equal(
      (await legacyStorage.get("workspace:manifest")).object_key,
      legacyKey,
    );
    await workspace.release();
    assert.equal(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS n FROM resource_observations WHERE status='pending'",
          )
          .first()
      ).n,
      0,
    );
    assert.equal(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS n FROM usage_reservations WHERE state='reserved'",
          )
          .first()
      ).n,
      0,
    );
    const ledger = (
      await db
        .prepare(
          "SELECT SUM(quantity) AS n FROM usage_ledger WHERE resource='container' AND unit='wall_ms'",
        )
        .first()
    ).n;
    assert.ok(ledger > 0);
    assert.equal(
      (await db.prepare("SELECT COUNT(*) AS n FROM workspace_versions").first())
        .n,
      2,
    );
  },
);
