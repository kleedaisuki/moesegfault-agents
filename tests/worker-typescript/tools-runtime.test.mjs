import { nodePlatform } from "./node-platform.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve(".temp/worker-typescript/tools");
await mkdir(directory, { recursive: true });
await build({
  entryPoints: [
    "apps/worker/src/tools.ts",
    "apps/worker/src/tools/mcp.ts",
    "apps/worker/src/tools/gate.ts",
  ],
  outdir: directory,
  bundle: true,
  format: "esm",
  platform: "neutral",
  plugins: [nodePlatform],
});
const { withOperation } = await import(`${directory}/tools/gate.js`);
const { executeTool, registeredTools, operationIdentity } = await import(
  `${directory}/tools.js`
);
const {
  prepareMcp,
  mcpDefinitions,
  executeMcp,
  refreshMcpAuthorization,
  resumeMcpApproval,
} = await import(`${directory}/tools/mcp.js`);

class MemoryStorage {
  values = new Map();
  async get(key) {
    return Array.isArray(key)
      ? new Map(
          key
            .filter((item) => this.values.has(item))
            .map((item) => [item, this.values.get(item)]),
        )
      : this.values.get(key);
  }
  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    if (Array.isArray(key)) {
      for (const item of key) this.values.delete(item);
    } else this.values.delete(key);
  }
}
function context() {
  return {
    owner: "acct_tools",
    sessionId: "sess_tools",
    agent: { tools: [{ name: "time" }], workspace: false },
    state: { storage: new MemoryStorage() },
    env: {
      DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64url"),
      HOSTED_TOOL_RUNTIMES: "mcp",
    },
  };
}
const declaration = {
  type: "mcp",
  server_label: "docs",
  server_url: "https://tools.example.com/mcp",
  authorization: "secret",
  require_approval: "never",
};
function fixture(token = "secret") {
  const calls = [];
  return {
    calls,
    async fetch(_url, init) {
      const request = JSON.parse(init.body),
        headers = new Headers(init.headers);
      calls.push({ request, headers });
      assert.equal(headers.get("Authorization"), `Bearer ${token}`);
      let result;
      switch (request.method) {
        case "server/discover":
          result = { supportedVersions: ["2026-07-28"] };
          break;
        case "tools/list":
          result = {
            tools: [
              {
                name: "read",
                description: "Read a document",
                inputSchema: {
                  type: "object",
                  properties: {
                    path: { type: "string", "x-mcp-header": "Path" },
                  },
                  required: ["path"],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          };
          break;
        case "tools/call":
          result = {
            content: [{ type: "text", text: "document text" }],
            isError: false,
          };
          break;
        default:
          throw new Error(`Unexpected RPC ${request.method}`);
      }
      const body = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      return new Response(
        request.method === "tools/call" ? `data: ${body}\n\n` : body,
        {
          headers: {
            "Content-Type":
              request.method === "tools/call"
                ? "text/event-stream"
                : "application/json",
          },
        },
      );
    },
  };
}

test("pinned registered time tool works with legacy object tool definitions", async () => {
  const ctx = context();
  assert.deepEqual(
    registeredTools(ctx.agent).map((tool) => tool.name),
    ["time"],
  );
  const result = JSON.parse(
    (
      await executeTool(ctx, {
        name: "time",
        arguments: "{}",
        call_id: "call_time",
      })
    ).output,
  );
  assert.ok(Math.abs(result.unix_ms - Date.now()) < 1000);
  assert.equal(new Date(result.utc).getTime(), result.unix_ms);
  await assert.rejects(
    executeTool(ctx, { name: "bash", arguments: '{"command":"pwd"}' }),
    (error) => error.code === "unregistered_tool",
  );
});

test("MCP discovery, sealed credentials, current protocol, SSE and retained result replay", async () => {
  const original = globalThis.fetch,
    remote = fixture();
  globalThis.fetch = remote.fetch;
  try {
    const ctx = context(),
      snapshot = await prepareMcp(ctx, "resp_mcp", [declaration]);
    assert.equal(snapshot.servers[0].discovery_error, undefined);
    assert.ok(!JSON.stringify(snapshot).includes("Bearer secret"));
    const tools = mcpDefinitions(snapshot);
    assert.equal(tools.length, 1);
    const call = {
      call_id: "call_mcp",
      name: tools[0].name,
      arguments: '{"path":"résumé.md"}',
    };
    const first = await executeMcp(ctx, snapshot, call),
      second = await executeMcp(ctx, snapshot, call);
    assert.deepEqual(first, second);
    assert.equal(first.items[0].type, "mcp_call");
    assert.equal(first.items[0].status, "completed");
    assert.equal(
      remote.calls.filter((call) => call.request.method === "tools/call")
        .length,
      1,
    );
    const dispatched = remote.calls.at(-1);
    assert.equal(dispatched.headers.get("Mcp-Method"), "tools/call");
    assert.equal(
      dispatched.headers.get("Mcp-Param-Path"),
      `=?base64?${Buffer.from("résumé.md").toString("base64")}?=`,
    );
    assert.equal(
      dispatched.request.params._meta[
        "io.modelcontextprotocol/protocolVersion"
      ],
      "2026-07-28",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("MCP approval is a real pause and an ambiguous call is never dispatched twice", async () => {
  const original = globalThis.fetch,
    remote = fixture();
  globalThis.fetch = remote.fetch;
  try {
    const ctx = context(),
      snapshot = await prepareMcp(ctx, "resp_approval", [
        { ...declaration, require_approval: "always" },
      ]);
    const call = {
      call_id: "call_approval",
      name: mcpDefinitions(snapshot)[0].name,
      arguments: '{"path":"one.md"}',
    };
    const pending = await executeMcp(ctx, snapshot, call);
    assert.equal(pending.pending, true);
    assert.equal(pending.items[0].type, "mcp_approval_request");
    assert.equal(
      remote.calls.filter((call) => call.request.method === "tools/call")
        .length,
      0,
    );
    globalThis.fetch = async (_url, init) => {
      if (JSON.parse(init.body).method === "tools/call")
        throw new Error("connection lost");
      return remote.fetch(_url, init);
    };
    await assert.rejects(
      executeMcp(ctx, snapshot, call, {
        approval_request_id: pending.items[0].id,
        approve: true,
      }),
      (error) => error.code === "tool_outcome_unknown",
    );
    globalThis.fetch = remote.fetch;
    await assert.rejects(
      executeMcp(ctx, snapshot, call),
      (error) => error.code === "tool_outcome_unknown",
    );
    assert.equal(
      remote.calls.filter((call) => call.request.method === "tools/call")
        .length,
      0,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("MCP approval successor rotates credentials while retaining original effect identity", async () => {
  const original = globalThis.fetch,
    old = fixture();
  globalThis.fetch = old.fetch;
  try {
    const ctx = context();
    ctx.responseId = "resp_old";
    ctx.runId = "run_old";
    ctx.round = 3;
    const snapshot = await prepareMcp(ctx, ctx.responseId, [
      { ...declaration, require_approval: "always" },
    ]);
    const call = {
      call_id: "reused_provider_id",
      name: mcpDefinitions(snapshot)[0].name,
      arguments: '{"path":"approved.md"}',
    };
    const pending = await executeMcp(ctx, snapshot, call);
    const rotated = fixture("rotated");
    globalThis.fetch = rotated.fetch;
    ctx.responseId = "resp_new";
    ctx.runId = "run_successor";
    ctx.round = 0;
    const refreshed = await refreshMcpAuthorization(ctx, snapshot, [
      { ...declaration, authorization: "rotated", require_approval: "always" },
    ]);
    assert.equal(refreshed.servers[0].response, "resp_old");
    assert.ok(!JSON.stringify(refreshed).includes("Bearer rotated"));
    const approval = {
      type: "mcp_approval_response",
      approval_request_id: pending.items[0].id,
      approve: true,
    };
    const result = await resumeMcpApproval(ctx, refreshed, approval);
    assert.equal(result.items[0].status, "completed");
    assert.deepEqual(await resumeMcpApproval(ctx, refreshed, approval), result);
    assert.equal(
      rotated.calls.filter((call) => call.request.method === "tools/call")
        .length,
      1,
    );
    ctx.responseId = "resp_missing_auth";
    await assert.rejects(
      refreshMcpAuthorization(ctx, snapshot, []),
      (error) => error.code === "mcp_authorization_required",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("round-qualified tool identities preserve UTF-8 framing and undefined-round adapters", () => {
  const ctx = {
    ...context(),
    responseId: "resp_same",
    runId: "run_🐾",
    round: 0,
  };
  const call = { id: "provider-item", call_id: "call_é" };
  assert.equal(
    operationIdentity(ctx, call),
    `${Buffer.byteLength(ctx.runId)}:${ctx.runId}:0:${Buffer.byteLength(call.call_id)}:${call.call_id}`,
  );
  assert.notEqual(
    operationIdentity(ctx, call),
    operationIdentity({ ...ctx, round: 1 }, call),
  );
  assert.equal(
    operationIdentity({ ...ctx, round: undefined }, call),
    "resp_same:provider-item",
  );
  assert.equal(
    operationIdentity({ ...ctx, round: undefined }, call, "call"),
    "resp_same:call_é",
  );
});

test("MCP same provider name/item/call ID in two rounds is a new effect, not a retry", async () => {
  const original = globalThis.fetch,
    remote = fixture();
  globalThis.fetch = remote.fetch;
  try {
    const ctx = {
      ...context(),
      responseId: "resp_rounds",
      runId: "run_rounds",
      round: 0,
    };
    const snapshot = await prepareMcp(ctx, ctx.responseId, [declaration]);
    const call = {
      id: "item_reused",
      call_id: "call_reused",
      name: mcpDefinitions(snapshot)[0].name,
      arguments: '{"path":"first.md"}',
    };
    const first = await executeMcp(ctx, snapshot, call);
    assert.deepEqual(await executeMcp(ctx, snapshot, call), first);
    ctx.round = 1;
    const next = { ...call, arguments: '{"path":"second.md"}' };
    const second = await executeMcp(ctx, snapshot, next);
    assert.deepEqual(await executeMcp(ctx, snapshot, next), second);
    const effects = remote.calls.filter(
      (value) => value.request.method === "tools/call",
    );
    assert.equal(effects.length, 2);
    assert.deepEqual(
      effects.map((value) => value.request.params.arguments.path),
      ["first.md", "second.md"],
    );
    assert.notEqual(effects[0].request.id, effects[1].request.id);
  } finally {
    globalThis.fetch = original;
  }
});

test("multiple MCP approvals map their original calls and use the archived SDK error unions", async () => {
  const original = globalThis.fetch,
    remote = fixture();
  globalThis.fetch = remote.fetch;
  try {
    const ctx = {
      ...context(),
      responseId: "resp_multiple",
      runId: "run_multiple",
      round: 2,
    };
    const snapshot = await prepareMcp(ctx, ctx.responseId, [
      { ...declaration, require_approval: "always" },
    ]);
    const first = {
      call_id: "call_first",
      name: mcpDefinitions(snapshot)[0].name,
      arguments: '{"path":"first.md"}',
    };
    const second = {
      ...first,
      call_id: "call_second",
      arguments: '{"path":"second.md"}',
    };
    const waitingFirst = await executeMcp(ctx, snapshot, first),
      waitingSecond = await executeMcp(ctx, snapshot, second);
    ctx.round = 0;
    ctx.runId = "run_successor";
    const approved = await resumeMcpApproval(ctx, snapshot, {
      type: "mcp_approval_response",
      approval_request_id: waitingSecond.items[0].id,
      approve: true,
    });
    assert.equal(approved.tool_call_id, "call_second");
    assert.equal(approved.call.arguments, second.arguments);
    const denied = await resumeMcpApproval(ctx, snapshot, {
      type: "mcp_approval_response",
      approval_request_id: waitingFirst.items[0].id,
      approve: false,
    });
    assert.equal(denied.tool_call_id, "call_first");
    assert.deepEqual(denied.items[0].error, {
      type: "mcp_protocol_error",
      code: -32000,
      message: "MCP tool call was not approved",
    });
    assert.deepEqual(
      remote.calls
        .filter((value) => value.request.method === "tools/call")
        .map((value) => value.request.params.arguments.path),
      ["second.md"],
    );
    globalThis.fetch = async (url, init) => {
      const request = JSON.parse(init.body);
      if (request.method === "tools/call")
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Actual remote tool error" }],
          },
        });
      return remote.fetch(url, init);
    };
    const immediate = await prepareMcp(ctx, "resp_remote_error", [declaration]),
      error = await executeMcp(ctx, immediate, {
        call_id: "call_error",
        name: mcpDefinitions(immediate)[0].name,
        arguments: '{"path":"error.md"}',
      });
    assert.deepEqual(error.items[0].error, {
      type: "mcp_tool_execution_error",
      content: [{ type: "text", text: "Actual remote tool error" }],
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("actor operation gate serializes effects, permits scoped reentry and rejects stale authority", async () => {
  const state = {},
    order = [];
  let releaseFirst, startedFirst, oldScope;
  const firstStarted = new Promise((resolve) => {
      startedFirst = resolve;
    }),
    firstHeld = new Promise((resolve) => {
      releaseFirst = resolve;
    });
  const first = withOperation(state, async (scope) => {
    oldScope = scope;
    order.push("first");
    await withOperation(
      state,
      () => {
        order.push("nested");
      },
      scope,
    );
    startedFirst();
    await firstHeld;
    order.push("first.done");
  });
  await firstStarted;
  const second = withOperation(state, () => {
    order.push("second");
  });
  await withOperation({}, () => {
    order.push("independent");
  });
  assert.deepEqual(order, ["first", "nested", "independent"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, [
    "first",
    "nested",
    "independent",
    "first.done",
    "second",
  ]);
  let startedNext, releaseNext;
  const nextStarted = new Promise((resolve) => {
      startedNext = resolve;
    }),
    nextHeld = new Promise((resolve) => {
      releaseNext = resolve;
    });
  const next = withOperation(state, async () => {
    startedNext();
    await nextHeld;
  });
  await nextStarted;
  let staleRan = false;
  const stale = withOperation(
    state,
    () => {
      staleRan = true;
    },
    oldScope,
  );
  await Promise.resolve();
  assert.equal(staleRan, false);
  releaseNext();
  await Promise.all([next, stale]);
  assert.equal(staleRan, true);
  await assert.rejects(
    withOperation(state, () => {
      throw new Error("effect failed");
    }),
    /effect failed/,
  );
  assert.equal(await withOperation(state, () => 42), 42);
});
