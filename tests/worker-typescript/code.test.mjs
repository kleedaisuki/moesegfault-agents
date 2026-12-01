import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

const cid = `cntr_${"a".repeat(32)}`,
  artifactId = `pyart_${"b".repeat(64)}`,
  artifact = Buffer.from("value\n42\n"),
  sha = createHash("sha256").update(artifact).digest("hex");
test(
  "native Code Interpreter persists dispatch, publishes immutable file, reuses CID and borrows source kernel",
  { timeout: 30000 },
  async () => {
    const script = `import {executeCode,codeResourceRoute} from './apps/worker/src/tools/code.ts';import {ensureAllowance} from './apps/worker/src/billing.ts';import {writeChunkJson} from './apps/worker/src/persistence.ts';
export class CodeActor {constructor(state,env){let running=false;const container={get running(){return running},start(){running=true},async destroy(){running=false},async setInactivityTimeout(){},getTcpPort(){return {fetch(r){const u=new URL(r.url);return fetch(new Request('https://code.fixture'+u.pathname+u.search,r))}}}};this.state=new Proxy(state,{get(t,p){if(p==='container')return container;const v=Reflect.get(t,p,t);return typeof v==='function'?v.bind(t):v}});this.env=env;}
async alarm(){}
async fetch(req){const a=await req.clone().json();const session=a.source||'source';const context={env:this.env,owner:'owner',sessionId:session,agent:{workspace:false},state:this.state,runId:'run-code'};try{if(a.legacySeed){const row=await this.env.DB.prepare("SELECT * FROM code_contexts WHERE account_id='owner' AND source_session_id='source' AND state='ready'").first();await writeChunkJson(this.state.storage,'code-resources.v1',{current:row.allocation_id,resources:{[row.allocation_id]:{allocation:row,policy:{type:'disabled'},backend:{type:'managed'}}}});await this.state.storage.delete('code:policy:'+row.allocation_id);await writeChunkJson(this.state.storage,'hosted:code:'+a.scope,{context:row.container_id,imported:0,submitted:true,published:[],acknowledged:[]});await this.state.storage.put('workspace:python-dispatch:'+a.wire,{boot:'fixed-boot',request_hash:a.hash});return Response.json({ok:true})}if(new URL(req.url).pathname.startsWith('/code-resources/'))return await codeResourceRoute(context,req);await ensureAllowance(this.env,'owner');await this.env.DB.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('run-code','owner','source','run:run-code','fixture',20000,'reserved',?,?) ON CONFLICT DO NOTHING").bind(Math.floor(Date.now()/1000),Math.floor(Date.now()/1000)).run();return Response.json(await executeCode(context,a.call,a.options));}catch(e){return Response.json({error:e.message,stack:e.stack},{status:e.status||500})}}}
export default {fetch(req,env){return env.SESSIONS.get(env.SESSIONS.idFromName('owner:'+new URL(req.url).searchParams.get('actor'))).fetch(req)}};`;
    const compiled = await build({
      stdin: {
        contents: script,
        resolveDir: process.cwd(),
        sourcefile: "code-fixture.ts",
      },
      bundle: true,
      format: "esm",
      external: ["cloudflare:workers"],
      write: false,
    });
    let posts = 0,
      prepares = 0,
      acks = 0,
      contextLive = false;
    const results = new Map();
    const config = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        script: compiled.outputFiles[0].text,
        modules: true,
        compatibilityDate: "2026-10-23",
        d1Databases: ["DB"],
        r2Buckets: ["WORKSPACES"],
        durableObjects: {
          SESSIONS: { className: "CodeActor", useSQLite: true },
          SESSION_4G: { className: "CodeActor", useSQLite: true },
        },
        bindings: {
          RUN_RESOURCE_RESERVATION_MICROUSD: "20000",
          FREE_GRANT_BUDGET_MICROUSD_PER_DAY: "100000000",
          RESOURCE_PRICING_JSON: config.env.staging.vars.RESOURCE_PRICING_JSON,
        },
        outboundService: async (req) => {
          const path = new URL(req.url).pathname;
          assert.ok(req.headers.get("authorization")?.startsWith("Bearer "));
          if (path === "/health")
            return Response.json({ boot_id: "fixed-boot" });
          if (path === "/v1/python/contexts" && req.method === "POST") {
            prepares++;
            contextLive = true;
            const body = await req.json();
            assert.equal(body.memory_limit, "1g");
            assert.deepEqual(body.network_policy, { type: "disabled" });
            return Response.json(
              { container_id: cid },
              { headers: { "X-Code-Boot-Id": "fixed-boot" } },
            );
          }
          if (path === `/v1/python/contexts/${cid}`) {
            if (req.method === "DELETE") {
              contextLive = false;
              return new Response(null, { status: 204 });
            }
            return contextLive
              ? Response.json({ container_id: cid, status: "running" })
              : new Response(null, { status: 404 });
          }
          if (path === "/v1/python" && req.method === "POST") {
            const body = await req.json();
            assert.ok(
              !results.has(body.id),
              "accepted Python must never be resubmitted",
            );
            posts++;
            const result = {
              id: body.id,
              container_id: cid,
              outputs: [
                {
                  type: "logs",
                  logs: body.code === "print(42)" ? "42\n" : "43\n",
                },
              ],
              artifacts:
                body.code === "print(42)"
                  ? [
                      {
                        id: artifactId,
                        filename: "result.csv",
                        path: "result.csv",
                        bytes: artifact.length,
                        sha256: sha,
                        mime_type: "text/csv",
                      },
                    ]
                  : [],
              artifact_error: null,
              error: null,
              python_error: false,
              timed_out: false,
              cancelled: false,
              truncated: false,
              duration_ms: 5,
            };
            results.set(body.id, result);
            return Response.json(result);
          }
          if (path === `/v1/python/artifacts/${artifactId}`) {
            if (req.method === "DELETE") {
              acks++;
              return new Response(null, { status: 204 });
            }
            return new Response(artifact, {
              headers: {
                "Content-Length": String(artifact.length),
                "X-Content-Sha256": sha,
                "Content-Type": "text/csv",
              },
            });
          }
          if (path.startsWith("/v1/python/")) {
            const value = results.get(path.split("/").at(-1));
            return value
              ? Response.json(value)
              : new Response(null, { status: 404 });
          }
          throw Error("Unexpected supervisor " + req.method + " " + path);
        },
      }),
    );
    try {
      const db = await mf.getD1Database("DB");
      for (const name of (await readdir("migrations"))
        .filter((n) => n.endsWith(".sql"))
        .sort()) {
        const parsed = spawnSync(
          "python3",
          [
            "-c",
            'import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))',
          ],
          {
            input: await readFile("migrations/" + name, "utf8"),
            encoding: "utf8",
          },
        );
        assert.equal(parsed.status, 0, parsed.stderr);
        await db.batch(JSON.parse(parsed.stdout).map((s) => db.prepare(s)));
      }
      await db.batch([
        db.prepare(
          "INSERT INTO accounts VALUES('owner','fixture','owner',0,0)",
        ),
        db.prepare(
          "INSERT INTO agents VALUES('agent','owner','fixture','{}',0,0,NULL)",
        ),
      ]);
      for (const session of ["source", "guest"])
        await db
          .prepare(
            "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,'owner','agent',?,'active','{}','hash',0,0,'basic1g')",
          )
          .bind(session, session)
          .run();
      const call = {
          call_id: "first",
          name: "__agents_code_interpreter",
          arguments: JSON.stringify({ code: "print(42)" }),
        },
        options = { type: "code_interpreter", container: { type: "auto" } };
      const send = async (body, actor = "source") => {
        const response = await mf.dispatchFetch(
          "https://test/?actor=" + actor,
          { method: "POST", body: JSON.stringify(body) },
        );
        const value = await response.json();
        assert.equal(response.status, 200, JSON.stringify(value));
        return value;
      };
      const first = await send({ call, options });
      assert.equal(posts, 1);
      assert.equal(prepares, 1);
      assert.equal(acks, 1);
      assert.equal(first.items[0].type, "code_interpreter_call");
      assert.equal(first.items[0].container_id, cid);
      const output = JSON.parse(first.output);
      assert.equal(output.outputs[0].logs, "42\n");
      assert.equal(output.files.length, 1);
      assert.deepEqual(await send({ call, options }), first);
      assert.equal(posts, 1);
      assert.equal(acks, 1);
      const file = await db
        .prepare("SELECT * FROM space_files WHERE id=?")
        .bind(output.files[0].file_id)
        .first();
      assert.equal(file.status, "processed");
      const bucket = await mf.getR2Bucket("WORKSPACES");
      assert.equal(
        await (await bucket.get(file.object_key)).text(),
        artifact.toString(),
      );
      const borrowed = await send(
        {
          source: "guest",
          call: {
            ...call,
            call_id: "second",
            arguments: JSON.stringify({ code: "print(43)" }),
          },
          options: { type: "code_interpreter", container: cid },
        },
        "guest",
      );
      assert.equal(JSON.parse(borrowed.output).outputs[0].logs, "43\n");
      assert.equal(posts, 2);
      assert.equal(prepares, 1);
      assert.equal(
        (
          await db
            .prepare(
              "SELECT COUNT(*) AS n FROM code_contexts WHERE state='ready'",
            )
            .first()
        ).n,
        1,
      );
      function canonical(value) {
        if (value === null || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map(canonical);
        return Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        );
      }
      const digest = (value) =>
        createHash("sha256").update(value).digest("hex");
      for (const lost of [false, true]) {
        const callId = lost ? "legacy-lost" : "legacy-known",
          execution = `run-code:call:${callId}`,
          scope = digest(JSON.stringify(["owner", "source", execution])),
          wire = digest(`pyexec_${scope}`);
        const request = {
          code: "print(43)",
          container_id: cid,
          timeout_ms: 120000,
          max_output_bytes: 1048576,
          memory_limit: "1g",
          network_policy: { type: "disabled" },
          id: wire,
        };
        await send({
          legacySeed: true,
          scope,
          wire,
          hash: digest(JSON.stringify(canonical(request))),
        });
        if (!lost)
          results.set(wire, {
            id: wire,
            container_id: cid,
            outputs: [{ type: "logs", logs: "legacy-known\n" }],
            artifacts: [],
            artifact_error: null,
            error: null,
            python_error: false,
            timed_out: false,
            cancelled: false,
            truncated: false,
            duration_ms: 1,
          });
        const replay = {
          call: {
            ...call,
            call_id: callId,
            arguments: JSON.stringify({ code: "print(43)" }),
          },
          options,
        };
        if (!lost) {
          const legacy = await send(replay);
          assert.equal(
            JSON.parse(legacy.output).outputs[0].logs,
            "legacy-known\n",
          );
          assert.equal(legacy.items[0].id, `hosted_${digest(execution)}`);
        } else {
          const response = await mf.dispatchFetch(
            "https://test/?actor=source",
            { method: "POST", body: JSON.stringify(replay) },
          );
          assert.equal(response.status, 409);
          assert.equal((await response.json()).error, "code_outcome_unknown");
        }
        assert.equal(
          posts,
          2,
          "legacy accepted dispatches must never be POSTed again",
        );
      }
      await db
        .prepare(
          "UPDATE code_contexts SET state='expired',ended_at_ms=? WHERE state='ready'",
        )
        .bind(Date.now())
        .run();
      assert.deepEqual(
        await send(
          {
            source: "guest",
            call: {
              ...call,
              call_id: "second",
              arguments: JSON.stringify({ code: "print(43)" }),
            },
            options: { type: "code_interpreter", container: cid },
          },
          "guest",
        ),
        borrowed,
      );
      assert.equal(posts, 2);
      assert.deepEqual(await send({ call, options }), first);
      assert.equal(posts, 2);
    } finally {
      await mf.dispose();
    }
  },
);
