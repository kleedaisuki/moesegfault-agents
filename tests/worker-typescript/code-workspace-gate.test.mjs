import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { nodePlatform } from "./node-platform.mjs";

const image = process.env.MAGENTS_GATE_DAEMON_IMAGE;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function docker(...args) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
class Storage {
  values = new Map();
  alarm = null;
  async get(key) {
    return Array.isArray(key)
      ? new Map(
          key
            .filter((key) => this.values.has(key))
            .map((key) => [key, structuredClone(this.values.get(key))]),
        )
      : structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "string") this.values.set(key, structuredClone(value));
    else
      for (const [name, item] of Object.entries(key))
        this.values.set(name, structuredClone(item));
  }
  async delete(key) {
    let count = 0;
    for (const name of Array.isArray(key) ? key : [key])
      count += Number(this.values.delete(name));
    return Array.isArray(key) ? count : !!count;
  }
  async list(options = {}) {
    return new Map(
      [...this.values]
        .filter(
          ([key]) =>
            (!options.prefix || key.startsWith(options.prefix)) &&
            (!options.start || key >= options.start),
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, options.limit ?? Infinity),
    );
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(value) {
    this.alarm = value;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
  async transaction(callback) {
    return callback(this);
  }
}
async function migrate(db) {
  for (const name of (await readdir("migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const source = await readFile(path.join("migrations", name), "utf8"),
      parsed = spawnSync(
        "python3",
        [
          "-c",
          'import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))',
        ],
        { input: source, encoding: "utf8" },
      );
    assert.equal(parsed.status, 0, parsed.stderr);
    await db.batch(
      JSON.parse(parsed.stdout).map((statement) => db.prepare(statement)),
    );
  }
}
class ContainerBridge {
  running = false;
  containerId;
  port;
  requests = [];
  pythonStarted;
  constructor() {
    this.dispatched = new Promise((resolve) => {
      this.pythonStarted = resolve;
    });
  }
  start(options) {
    const args = [
      "run",
      "--detach",
      "--memory",
      "1g",
      "--memory-swap",
      "1g",
      "--publish",
      "127.0.0.1::8080",
    ];
    for (const [key, value] of Object.entries(options.env))
      args.push("--env", `${key}=${value}`);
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
        const url = new URL(request.url),
          entry = {
            path: url.pathname,
            method: request.method,
            started: Date.now(),
          };
        this.requests.push(entry);
        if (entry.path === "/v1/python" && entry.method === "POST")
          this.pythonStarted();
        url.hostname = "127.0.0.1";
        url.port = String(this.port);
        const response = await fetch(url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: request.signal,
          duplex: "half",
        });
        entry.status = response.status;
        entry.completed = Date.now();
        return response;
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

test(
  "one real Jupyter operation and concurrent Bash share their actor authority",
  { skip: !image, timeout: 90000 },
  async (t) => {
    await mkdir(".temp", { recursive: true });
    const directory = await mkdtemp(path.resolve(".temp/code-workspace-gate-"));
    const previous = {
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
    };
    process.env.TMP = process.env.TEMP = process.env.TMPDIR = directory;
    t.after(() => {
      for (const [key, value] of Object.entries(previous))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    });
    await build({
      stdin: {
        resolveDir: path.resolve("."),
        contents: `export{executeCode,codeResourceRoute,finishCodeRun}from'./apps/worker/src/tools/code.ts';export{WorkspaceRuntime}from'./apps/worker/src/tools/workspace.ts';export{ensureAllowance,finishRun}from'./apps/worker/src/billing.ts';`,
      },
      outfile: path.join(directory, "runtime.js"),
      bundle: true,
      format: "esm",
      platform: "neutral",
      plugins: [nodePlatform],
    });
    const {
      executeCode,
      codeResourceRoute,
      finishCodeRun,
      WorkspaceRuntime,
      ensureAllowance,
      finishRun,
    } = await import(path.join(directory, "runtime.js"));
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
        script: 'export default{fetch(){return new Response("ok")}}',
        compatibilityDate: "2026-10-23",
        d1Databases: ["DB"],
        r2Buckets: ["WORKSPACES", "CONVERSATIONS"],
      }),
    );
    t.after(() => mf.dispose());
    const db = await mf.getD1Database("DB");
    await migrate(db);
    await db
      .prepare(
        "INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('gate-owner','https://fixture.example.com','gate',0,0)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('gate-agent','gate-owner','Gate','{}',0,0)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES('gate-session','gate-owner','gate-agent','gate','active','{}','hash',0,0)",
      )
      .run();
    const config = JSON.parse(await readFile("wrangler.jsonc", "utf8")).env
        .staging.vars,
      bucket = await mf.getR2Bucket("WORKSPACES");
    const WORKSPACES = new Proxy(bucket, {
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
        ...config,
        DB: db,
        WORKSPACES,
        CONVERSATIONS: await mf.getR2Bucket("CONVERSATIONS"),
        FREE_GRANT_BUDGET_MICROUSD_PER_DAY: "1000000000",
      },
      container = new ContainerBridge(),
      storage = new Storage(),
      state = {
        storage,
        container,
        waitUntil(promise) {
          void promise;
        },
      };
    t.after(() => container.destroy());
    await ensureAllowance(env, "gate-owner");
    const at = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        "INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('gate-run','gate-owner','gate-session','run:gate-run','fixture',20000,'reserved',?,?)",
      )
      .bind(at, at)
      .run();
    const context = {
        env,
        owner: "gate-owner",
        sessionId: "gate-session",
        responseId: "resp_gate",
        runId: "gate-run",
        round: 0,
        agent: { workspace: true, tools: ["bash"] },
        state,
      },
      workspace = new WorkspaceRuntime(context);
    let pythonError;
    const python = executeCode(
      context,
      {
        call_id: "gate-python",
        name: "__agents_code_interpreter",
        arguments: JSON.stringify({
          code: "import time\ntime.sleep(1.0)\nprint('python gate done')",
        }),
      },
      {
        container: {
          type: "auto",
          network_policy: { type: "disabled" },
          memory_limit: "1g",
        },
      },
    );
    void python.catch((error) => {
      pythonError = error;
      container.pythonStarted();
    });
    await container.dispatched;
    if (pythonError) throw pythonError;
    let running = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await workspace.request("/v1/status");
      running = (await response.json()).running;
      if (running) break;
      await wait(50);
    }
    assert.equal(
      running,
      true,
      "The real Jupyter request must own the daemon before the concurrent Bash request",
    );
    const bash = workspace.bash("concurrent-bash", {
      command: "printf 'bash gate done'",
      timeout_ms: 5000,
    });
    await wait(100);
    assert.equal(
      container.requests.some(
        (request) => request.path === "/v1/exec" && request.method === "POST",
      ),
      false,
      "Bash must not dispatch against a busy Jupyter supervisor",
    );
    const code = await python;
    assert.ok(
      JSON.stringify(code).includes("python gate done"),
      JSON.stringify(code),
    );
    const shell = await bash;
    assert.equal(shell.stdout, "bash gate done");
    assert.equal(shell.exit_code, 0);
    const codeRequest = container.requests.find(
        (request) => request.path === "/v1/python" && request.method === "POST",
      ),
      bashRequest = container.requests.find(
        (request) => request.path === "/v1/exec" && request.method === "POST",
      );
    assert.equal(codeRequest.status, 200);
    assert.equal(bashRequest.status, 200);
    assert.ok(bashRequest.started >= codeRequest.completed);
    const allocation = await db
      .prepare(
        "SELECT allocation_id,container_id FROM code_contexts WHERE account_id='gate-owner' AND source_session_id='gate-session' AND state='ready'",
      )
      .first();
    assert.ok(allocation);
    const closed = await codeResourceRoute(
      context,
      new Request("https://source.internal/code-resources/delete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agents-Code-Owner": "gate-owner",
        },
        body: JSON.stringify(allocation),
      }),
    );
    assert.equal(closed.status, 204);
    await finishCodeRun(context);
    await workspace.release();
    await finishRun(env, {
      id: "gate-run",
      owner: "gate-owner",
      sessionId: "gate-session",
      runId: "gate-run",
      reservedMicrousd: "20000",
      resourcePricingJson: env.RESOURCE_PRICING_JSON,
    });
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
  },
);
