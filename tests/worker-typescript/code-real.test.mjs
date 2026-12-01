import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";

const origin = process.env.MAGENTS_CODE_EXECUTOR_ORIGIN,
  token = process.env.MAGENTS_CODE_EXECUTOR_TOKEN;
const largeArtifact = process.env.MAGENTS_CODE_LARGE_ARTIFACT === "1";
async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test(
  "native Responses SDK contract executes real Jupyter, publishes CSV and borrows the closed source heap",
  { timeout: 120000, skip: !origin || !token },
  async () => {
    const wasmImports = new Map();
    const bundle = await build({
      entryPoints: ["apps/worker/src/index.ts"],
      bundle: true,
      format: "esm",
      write: false,
      loader: { ".gz": "binary" },
      target: "es2022",
      external: ["cloudflare:workers"],
      plugins: [
        {
          name: "compiled-wasm",
          setup(build) {
            build.onResolve({ filter: /\.wasm$/ }, (args) => {
              const source = resolve(args.resolveDir, args.path);
              const path = `./${createHash("sha256").update(source).digest("hex")}.wasm`;
              wasmImports.set(path, source);
              return { path, external: true };
            });
          },
        },
      ],
    });
    const entry = resolve(".temp/code-real-bundle/index.mjs");
    const key = "mag_code_real_synthetic_fixture",
      encryption = randomBytes(32),
      nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryption, nonce);
    cipher.setAAD(Buffer.from("byok:owner:executor"));
    const ciphertext = Buffer.concat([
      Buffer.from([1]),
      nonce,
      cipher.update(token),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
    const deployment = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
    let modelCalls = 0,
      pythonPosts = 0,
      prepares = 0,
      artifactReads = 0;
    let inputFileId;
    let enteredImport, continueImport;
    const importEntered = new Promise((resolve) => {
      enteredImport = resolve;
    });
    const importAllowed = new Promise((resolve) => {
      continueImport = resolve;
    });
    const codes = [];
    let enteredCancelledCell, observedCancel;
    const cancelledCellEntered = new Promise((resolve) => {
      enteredCancelledCell = resolve;
    });
    const cancelObserved = new Promise((resolve) => {
      observedCancel = resolve;
    });
    let cancelledWire;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: dirname(entry),
        modules: [
          {
            type: "ESModule",
            path: entry,
            contents: bundle.outputFiles[0].text,
          },
          ...(await Promise.all(
            [...wasmImports].map(async ([path, source]) => ({
              type: "CompiledWasm",
              path: resolve(dirname(entry), path),
              contents: await readFile(source),
            })),
          )),
        ],
        compatibilityDate: "2026-10-23",
        d1Databases: ["DB"],
        r2Buckets: ["WORKSPACES", "CONVERSATIONS", "DIAGNOSTICS"],
        durableObjects: Object.fromEntries(
          [
            ["SESSIONS", "Session"],
            ["SESSION_4G", "Session4G"],
            ["AUTH_SESSIONS", "AuthSession"],
            ["CONVERSATION_STATE", "ConversationState"],
            ["MODEL_OPERATIONS", "ModelOperation"],
            ["FILE_INGEST", "FileIngest"],
          ].map(([name, className]) => [name, { className, useSQLite: true }]),
        ),
        bindings: {
          ENVIRONMENT: "test",
          APP_ORIGIN: "https://agents.test",
          ALLOWED_ORIGIN: "https://agents.test",
          DATA_ENCRYPTION_KEY: encryption.toString("base64url"),
          IDENTITY_ISSUER: "https://identity.test",
          BILLING_PRODUCT_ID: "agents",
          HOSTED_TOOL_RUNTIMES: "code_interpreter",
          RESOURCE_PRICING_JSON:
            deployment.env.staging.vars.RESOURCE_PRICING_JSON,
          RUN_RESOURCE_RESERVATION_MICROUSD: "20000",
          FREE_GRANT_BUDGET_MICROUSD_PER_DAY: "100000000",
          MODEL_REGISTRY_JSON: JSON.stringify([
            {
              provider: "openrouter",
              model: "fixture",
              context_window: 32768,
              max_output_tokens: 512,
            },
          ]),
          MODEL_PRICING_JSON: JSON.stringify({
            "openrouter/fixture": {
              input_microusd_per_million: 300000,
              cached_input_microusd_per_million: 6000,
              output_microusd_per_million: 1200000,
              revision: "fixture",
            },
          }),
          OPENROUTER_API_KEY: "synthetic-model-only-key",
        },
        outboundService: async (request) => {
          const url = new URL(request.url);
          if (url.origin === "https://owned-executor.fixture") {
            assert.equal(
              request.headers.get("authorization"),
              `Bearer ${token}`,
            );
            if (url.pathname === "/v1/python" && request.method === "POST") {
              pythonPosts++;
              const cell = await request.clone().json();
              codes.push(cell.code);
              if (cell.code.includes("cancel-me")) {
                cancelledWire = cell.id;
                enteredCancelledCell();
              }
            }
            if (
              url.pathname === "/v1/python/contexts" &&
              request.method === "POST"
            )
              prepares++;
            if (
              url.pathname.startsWith("/v1/python/artifacts/") &&
              request.method === "GET"
            )
              artifactReads++;
            if (
              url.pathname.startsWith("/v1/python/files/") &&
              request.method === "PUT"
            ) {
              enteredImport();
              await importAllowed;
            }
            if (
              request.method === "DELETE" &&
              url.pathname === `/v1/python/${cancelledWire}`
            )
              observedCancel();
            const body = ["GET", "HEAD"].includes(request.method)
              ? undefined
              : new Uint8Array(await request.arrayBuffer());
            return fetch(`${origin}${url.pathname}${url.search}`, {
              method: request.method,
              headers: request.headers,
              body,
              redirect: "manual",
            });
          }
          assert.equal(url.origin, "https://openrouter.ai");
          assert.equal(
            request.headers.get("authorization"),
            "Bearer synthetic-model-only-key",
          );
          modelCalls++;
          const input = await request.json(),
            toolDone = input.messages.some(
              (message) => message.role === "tool",
            ),
            second = input.messages.some(
              (message) =>
                typeof message.content === "string" &&
                message.content.includes("add one"),
            );
          const cancellation = input.messages.some(
            (message) =>
              typeof message.content === "string" &&
              message.content.includes("cancel wait"),
          );
          const code = cancellation
            ? "import time; time.sleep(30) # cancel-me"
            : second
              ? "print(retained_value + 1)"
              : [
                  "from pathlib import Path",
                  `source = Path('/mnt/inputs/${inputFileId}/content')`,
                  "retained_value = int(source.read_text()) + 2",
                  "try:",
                  " source.write_text('mutate')",
                  " raise RuntimeError('input was writable')",
                  "except PermissionError:",
                  " print('readonly')",
                  "Path('result.csv').write_bytes(b'value\\n42\\n')",
                  ...(largeArtifact
                    ? ["Path('large.bin').write_bytes(b'x' * 16777216)"]
                    : []),
                  "print(retained_value)",
                ].join("\n");
          const message = toolDone
            ? { role: "assistant", content: second ? "43" : "42" }
            : {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "same-call-id",
                    type: "function",
                    function: {
                      name: "__agents_code_interpreter",
                      arguments: JSON.stringify({ code }),
                    },
                  },
                ],
              };
          return Response.json({
            id: `model-${modelCalls}`,
            model: "fixture",
            choices: [
              {
                index: 0,
                message,
                finish_reason: toolDone ? "stop" : "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              prompt_tokens_details: { cached_tokens: 0 },
              cost: 0.00001,
            },
          });
        },
      }),
    );
    try {
      const db = await mf.getD1Database("DB");
      for (const name of (await readdir("migrations"))
        .filter((name) => name.endsWith(".sql"))
        .sort()) {
        const parsed = spawnSync(
          "python3",
          [
            "-c",
            'import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))',
          ],
          {
            input: await readFile(`migrations/${name}`, "utf8"),
            encoding: "utf8",
          },
        );
        assert.equal(parsed.status, 0, parsed.stderr);
        await db.batch(
          JSON.parse(parsed.stdout).map((statement) => db.prepare(statement)),
        );
      }
      await db.batch([
        db.prepare(
          "INSERT INTO accounts VALUES('owner','fixture','owner',0,0)",
        ),
        db
          .prepare(
            "INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('api','owner','fixture',?,'mag_code',0)",
          )
          .bind(createHash("sha256").update(key).digest("base64url")),
        db
          .prepare(
            "INSERT INTO provider_keys(id,account_id,provider,protocol,base_url,name,key_encrypted,created_at,updated_at) VALUES('executor','owner','executor','openai','https://owned-executor.fixture','isolated daemon',?,0,0)",
          )
          .bind(ciphertext),
      ]);
      const request = async (
        method,
        path,
        body,
        expected = 200,
        headers = {},
      ) => {
        const response = await mf.dispatchFetch(`https://agents.test${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        assert.equal(response.status, expected, `${method} ${path}: ${text}`);
        return { body: text ? JSON.parse(text) : null, response };
      };
      const agent = (
        await request(
          "POST",
          "/v1/agents",
          {
            name: "real Code",
            tools: [],
            workspace: false,
            instructions: "Execute code once and report its result.",
            model: { provider: "openrouter", model: "fixture" },
            tool_services: {
              code_interpreter: {
                provider: "workspace_daemon",
                credential_id: "executor",
              },
            },
          },
          201,
        )
      ).body;
      const inputBytes = Buffer.from("40\n");
      const uploaded = await mf.dispatchFetch(
        "https://agents.test/v1/files?filename=source.txt&purpose=user_data",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "text/plain",
            "Content-Length": String(inputBytes.length),
            "X-Content-Sha256": createHash("sha256")
              .update(inputBytes)
              .digest("hex"),
          },
          body: inputBytes,
        },
      );
      assert.equal(uploaded.status, 200, await uploaded.clone().text());
      inputFileId = (await uploaded.json()).id;
      const input = {
        model: agent.id,
        input: "Create the CSV and print 42.",
        include: ["code_interpreter_call.outputs"],
        tools: [
          {
            type: "code_interpreter",
            container: { type: "auto", file_ids: [inputFileId] },
          },
        ],
      };
      const firstPending = request("POST", "/v1/responses", input, 200, {
        "Idempotency-Key": "real-code-first",
      });
      await Promise.race([
        importEntered,
        firstPending.then((value) => {
          throw new Error(
            "Response ended before code import: " + JSON.stringify(value.body),
          );
        }),
      ]);
      try {
        const blocked = await request(
          "DELETE",
          `/v1/files/${inputFileId}`,
          undefined,
          409,
        );
        assert.equal(blocked.body.error.code, "file_in_use");
      } finally {
        continueImport();
      }
      const first = await firstPending;
      assert.equal(first.body.status, "completed", JSON.stringify(first.body));
      const code = first.body.output.find(
        (item) => item.type === "code_interpreter_call",
      );
      assert.ok(code);
      assert.ok(
        code.outputs.some(
          (output) => output.type === "logs" && output.logs.includes("42"),
        ),
      );
      assert.equal(pythonPosts, 1);
      assert.equal(prepares, 1);
      assert.equal(modelCalls, 2);
      assert.ok(
        code.outputs.some(
          (output) =>
            output.type === "logs" && output.logs.includes("readonly"),
        ),
      );
      await request("DELETE", `/v1/files/${inputFileId}`);
      const publications = (await request("GET", "/v1/files")).body.data;
      assert.equal(publications.length, largeArtifact ? 2 : 1);
      const files = publications.filter(
        (file) => file.filename === "result.csv",
      );
      assert.equal(files.length, 1);
      if (largeArtifact) {
        const large = publications.find(
          (file) => file.filename === "large.bin",
        );
        assert.equal(large.bytes, 16777216);
        const content = await mf.dispatchFetch(
          `https://agents.test/v1/files/${large.id}/content`,
          { headers: { Authorization: `Bearer ${key}` } },
        );
        assert.equal(content.status, 200);
        const bytes = new Uint8Array(await content.arrayBuffer());
        assert.equal(bytes.length, 16777216);
        assert.equal(
          createHash("sha256").update(bytes).digest("hex"),
          createHash("sha256")
            .update(Buffer.alloc(16777216, 120))
            .digest("hex"),
        );
      }
      const fileResponse = await mf.dispatchFetch(
        `https://agents.test/v1/files/${files[0].id}/content`,
        { headers: { Authorization: `Bearer ${key}` } },
      );
      assert.equal(fileResponse.status, 200);
      assert.equal(await fileResponse.text(), "value\n42\n");
      assert.equal(
        (
          await request("POST", "/v1/responses", input, 200, {
            "Idempotency-Key": "real-code-first",
          })
        ).body.id,
        first.body.id,
      );
      assert.equal(pythonPosts, 1);
      assert.equal(modelCalls, 2);
      await request(
        "DELETE",
        `/v1/sessions/${first.response.headers.get("X-Agents-Session")}`,
      );
      const second = (
        await request("POST", "/v1/responses", {
          model: agent.id,
          input: "Reuse the existing Python variable and add one.",
          include: ["code_interpreter_call.outputs"],
          tools: [{ type: "code_interpreter", container: code.container_id }],
        })
      ).body;
      assert.equal(second.status, "completed", JSON.stringify(second));
      assert.ok(
        second.output.some(
          (item) =>
            item.type === "code_interpreter_call" &&
            item.container_id === code.container_id &&
            item.outputs.some(
              (output) => output.type === "logs" && output.logs.includes("43"),
            ),
        ),
      );
      assert.equal(pythonPosts, 2);
      assert.equal(prepares, 1);
      assert.equal(
        (await request("GET", "/v1/files")).body.data.length,
        largeArtifact ? 2 : 1,
      );
      assert.equal(
        artifactReads,
        largeArtifact ? 2 : 1,
        "unchanged artifact versions reuse published bytes",
      );
      if (process.env.MAGENTS_CODE_CANCEL === "1") {
        const running = (
          await request("POST", "/v1/responses", {
            model: agent.id,
            input: "cancel wait",
            background: true,
            tools: [{ type: "code_interpreter", container: code.container_id }],
          })
        ).body;
        await within(cancelledCellEntered, 10000, "Python was not dispatched");
        const started = Date.now();
        await request("POST", `/v1/responses/${running.id}/cancel`, {});
        await within(
          cancelObserved,
          5000,
          "Borrowed source cancellation was blocked",
        );
        assert.ok(Date.now() - started < 5000);
        for (let attempt = 0; attempt < 40; attempt++) {
          const ready = await db
            .prepare(
              "SELECT COUNT(*) AS count FROM execution_leases WHERE state='active'",
            )
            .first();
          if (!ready.count) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(
          (
            await db
              .prepare(
                "SELECT COUNT(*) AS count FROM execution_leases WHERE state='active'",
              )
              .first()
          ).count,
          0,
          "cancelled borrowed work releases local execution capacity",
        );
        assert.equal(
          (await request("GET", `/v1/responses/${running.id}`)).body.status,
          "cancelled",
        );
      }
      await request(
        "DELETE",
        `/v1/containers/${code.container_id}`,
        undefined,
        204,
      );
      const archived = await mf.dispatchFetch(
        `https://agents.test/v1/files/${files[0].id}/content`,
        { headers: { Authorization: `Bearer ${key}` } },
      );
      assert.equal(await archived.text(), "value\n42\n");
      console.log(
        JSON.stringify({
          real_jupyter: true,
          large_artifact: largeArtifact,
          model_calls: modelCalls,
          python_posts: pythonPosts,
          context_preparations: prepares,
          artifact_downloads: artifactReads,
          codes,
        }),
      );
    } finally {
      await mf.dispose();
    }
  },
);
