import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";

test("native billing grants, replays and settles model/resource usage once", async () => {
  const bundle = await build({
    stdin: {
      contents: `import * as b from './apps/worker/src/billing.ts';import {parseProviderJson} from './apps/worker/src/billing/exact-json.ts';
export default { async fetch(r,env) { const a=await r.json(),owner=a.owner||'owner';if(a.pricing)env={...env,MODEL_PRICING_JSON:a.pricing}; try {
if(a.op==='tariff'){const custom={...env,RESOURCE_PRICING_JSON:'{"version":"wide","tariffs":[{"resource":"worker","unit":"wide","microusd_numerator":9007199254740993,"quantity_denominator":9007199254740992,"price_version":"wide"}]}'};const run=await b.reserveAccountResources(custom,owner,'wide-tariff');await b.recordResource(custom,run,'wide','worker','wide',1);await b.finishRun(custom,run);return Response.json(await b.readUsageSummary(env,owner))}
if(a.op==='database'){const run=await b.reserveAccountResources(env,owner,'measured-sql');const measured={...env,DB:b.meteredDatabase(env,run,'fixture-sql')};await b.readUsageSummary(measured,owner);const row=await measured.DB.prepare('SELECT id FROM accounts WHERE id=?').bind(owner).first('id');await measured.DB.batch([measured.DB.prepare("INSERT INTO resource_system_state(key,value) VALUES('fixture-meter','measured')"),measured.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(owner)]);await b.finishRun(measured,run);return Response.json({row,summary:await b.readUsageSummary(measured,owner)})}
if(a.op==='sessionResources')return Response.json(await b.reserveSessionResources(env,owner,a.session,a.operation,a.amount));
if(a.op==='parse')return Response.json(parseProviderJson(a.text));
if(a.op==='grant'){await b.ensureAllowance(env,owner);return Response.json(await b.readUsageSummary(env,owner))}
if(a.op==='retention'){await b.registerStorageObject(env,'owner',null,'retained',1024,a.at-900000);await b.reconcileStorage(env,a.at);return Response.json(await b.readUsageSummary(env,owner))}
if(a.op==='reserve'||a.op==='fundedCall'){const run=await b.reserveRun(env,owner,null,a.runId||'run_test',a.requestHash||'request',{provider:a.provider||'deepseek',model:'test',context_window:10000,max_output_tokens:a.maxOutput??1000},a.inputBound??1000);if(a.op==='fundedCall')await fetch('https://provider.fixture/complete');return Response.json(run)}
if(a.op==='summary')return Response.json(await b.readUsageSummary(env,owner));
if(a.op==='require'){await b.requireResource(env,a.run,'pending.wall','worker','wall_ms');return Response.json({ok:true})}
if(a.op==='finish'){await b.finishRun(env,a.run);return Response.json({ok:true})}
if(a.op==='observed'){await b.recordResource(env,a.run,'pending.wall','worker','wall_ms',100);return Response.json({ok:true})}
if(a.op==='end'){await b.endExecution(env,a.run);return Response.json({ok:true})}
if(a.op==='settle'){await b.settleRun(env,a.run,a.usage||{input_tokens:100,output_tokens:20,cached_tokens:10});await b.recordResource(env,a.run,'wall','worker','wall_ms',100);await b.finishRun(env,a.run);return Response.json(await b.readUsageSummary(env,owner))}
} catch(e) { return Response.json({error:e.message,stack:e.stack},{status:e.status||500}) } } }`,
      resolveDir: process.cwd(),
      sourcefile: "billing-test.ts",
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  let providerCalls = 0;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      script: bundle.outputFiles[0].text,
      modules: true,
      compatibilityDate: "2026-10-23",
      d1Databases: ["DB"],
      outboundService: async () => {
        providerCalls++;
        return Response.json({ ok: true });
      },
      bindings: {
        RUN_RESOURCE_RESERVATION_MICROUSD: "20000",
        FREE_GRANT_BUDGET_MICROUSD_PER_DAY: "100000000",
        MODEL_PRICING_JSON: JSON.stringify({
          "openrouter/test": {
            input_microusd_per_million: 300000,
            cached_input_microusd_per_million: 6000,
            output_microusd_per_million: 1200000,
            revision: "test",
          },
          "deepseek/test": {
            input_microusd_per_million: 300000,
            cached_input_microusd_per_million: 6000,
            output_microusd_per_million: 1200000,
            revision: "test",
          },
        }),
        RESOURCE_PRICING_JSON: JSON.stringify({
          version: "test",
          tariffs: [
            {
              resource: "worker",
              unit: "wall_ms",
              microusd_numerator: 1,
              quantity_denominator: 10000,
              price_version: "test",
            },
            {
              resource: "r2_storage",
              unit: "byte_ms",
              microusd_numerator: 15000,
              quantity_denominator: "2592000000000000000",
              price_version: "test",
            },
            {
              resource: "d1",
              unit: "rows_read",
              microusd_numerator: 1,
              quantity_denominator: 1000,
              price_version: "test",
            },
            {
              resource: "d1",
              unit: "rows_written",
              microusd_numerator: 1,
              quantity_denominator: 1,
              price_version: "test",
            },
          ],
        }),
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const name of (await readdir("migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      const sql = await readFile(`migrations/${name}`, "utf8");
      const parsed = spawnSync(
        "python3",
        [
          "-c",
          'import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))',
        ],
        { input: sql, encoding: "utf8" },
      );
      assert.equal(parsed.status, 0, parsed.stderr);
      await db.batch(JSON.parse(parsed.stdout).map((s) => db.prepare(s)));
    }
    await db
      .prepare("INSERT INTO accounts VALUES('owner','test','owner',0,0)")
      .run();
    const requestError = async (body, code) => {
      const response = await mf.dispatchFetch("http://test", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.ok(response.status >= 400, JSON.stringify(data));
      assert.match(data.error, new RegExp(code));
      return data;
    };
    const request = async (body) => {
      const response = await mf.dispatchFetch("http://test", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data;
    };
    const exact = await request({
      op: "parse",
      text: '{"usage":{"cost":0.00000100000000000000001,"output_tokens":20},"message":"cost: 1.0"}',
    });
    assert.equal(exact.usage.cost, "0.00000100000000000000001");
    assert.equal(exact.usage.output_tokens, 20);
    assert.equal(exact.message, "cost: 1.0");
    let summary = await request({ op: "grant" });
    assert.equal(summary.wallet.budget_microusd, "1000000");
    const run = await request({ op: "reserve" });
    assert.deepEqual(await request({ op: "reserve" }), run);
    summary = await request({ op: "settle", run });
    assert.equal(summary.wallet.spent_microusd, "53");
    assert.equal(summary.wallet.reserved_microusd, "0");
    summary = await request({ op: "settle", run });
    assert.equal(summary.wallet.spent_microusd, "53");
    const at = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        "INSERT INTO subscription_snapshots(account_id,product_id,subscription_json,fetched_at,valid_until) VALUES('owner','agents',?,?,?)",
      )
      .bind(
        JSON.stringify([
          {
            id: "pro",
            product_id: "agents",
            status: "active",
            current_period_start: at - 60,
            current_period_end: at + 86400,
            entitlements: ["agents.tier.pro"],
          },
        ]),
        at,
        at + 300,
      )
      .run();
    summary = await request({ op: "grant" });
    assert.equal(summary.wallet.budget_microusd, "180000000");
    assert.equal(summary.wallet.spent_microusd, "53");
    assert.equal(
      (await request({ op: "grant" })).wallet.budget_microusd,
      "180000000",
    );
    const cutoff = Math.floor(Date.now() / 900000) * 900000;
    summary = await request({ op: "retention", at: cutoff });
    assert.equal(summary.wallet.spent_microusd, "54");
    assert.equal(
      (await request({ op: "retention", at: cutoff })).wallet.spent_microusd,
      "54",
    );
    assert.equal(
      (
        await db
          .prepare(
            "SELECT status FROM resource_storage_deficits WHERE object_key='retained'",
          )
          .first()
      ).status,
      "settled",
    );
    for (const owner of [
      "concurrent",
      "insufficient",
      "unknown-cost",
      "pending",
      "wide",
      "wide-model",
    ]) {
      await db
        .prepare("INSERT INTO accounts VALUES(?,'test',?,0,0)")
        .bind(owner, owner)
        .run();
      await request({ op: "grant", owner });
    }
    const concurrent = await Promise.all(
      ["one", "two"].map((runId) =>
        mf
          .dispatchFetch("http://test", {
            method: "POST",
            body: JSON.stringify({ op: "reserve", owner: "concurrent", runId }),
          })
          .then(async (r) => ({ status: r.status, body: await r.json() })),
      ),
    );
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
    assert.match(
      concurrent.find((r) => r.status === 409).body.error,
      /run_limit_exceeded/,
    );
    const active = concurrent.find((r) => r.status === 200).body;
    await request({ op: "end", run: active });
    assert.equal(
      (await request({ op: "summary", owner: "concurrent" })).wallet
        .reserved_microusd,
      "21500",
    );
    await request({
      op: "reserve",
      owner: "concurrent",
      runId: "after-local-end",
    });
    await db
      .prepare(
        "UPDATE usage_accounts SET budget_microusd=20100 WHERE account_id='insufficient'",
      )
      .run();
    await requestError(
      { op: "fundedCall", owner: "insufficient", runId: "not-funded" },
      "budget_exceeded",
    );
    assert.equal(providerCalls, 0);
    assert.equal(
      (await request({ op: "summary", owner: "insufficient" })).wallet
        .reserved_microusd,
      "0",
    );
    const openrouter = await request({
      op: "reserve",
      owner: "unknown-cost",
      provider: "openrouter",
      runId: "missing-cost",
    });
    await requestError(
      { op: "settle", run: openrouter },
      "openrouter_cost_missing",
    );
    await requestError(
      {
        op: "settle",
        run: openrouter,
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cached_tokens: 101,
          cost: "0.1",
        },
      },
      "completion_reservation_mismatch",
    );
    assert.equal(
      (await request({ op: "summary", owner: "unknown-cost" })).wallet
        .spent_microusd,
      "0",
    );
    await request({
      op: "settle",
      run: openrouter,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 10,
        cost: "0.00000100000000000000001",
      },
    });
    assert.equal(
      (await request({ op: "summary", owner: "unknown-cost" })).wallet
        .spent_microusd,
      "3",
    );
    const measured = await request({ op: "database" });
    assert.equal(measured.row, "owner");
    assert.ok(
      measured.summary.by_resource.some(
        (row) => row.resource === "d1" && BigInt(row.cost_microusd) > 0n,
      ),
    );
    assert.equal(
      (await request({ op: "tariff", owner: "wide" })).wallet.spent_microusd,
      "2",
    );
    await db
      .prepare(
        "UPDATE usage_accounts SET budget_microusd=10000000000 WHERE account_id='wide-model'",
      )
      .run();
    const wideModel = await request({
      op: "reserve",
      owner: "wide-model",
      runId: "wide-price",
      maxOutput: 1,
      inputBound: 0,
      pricing:
        '{"deepseek/test":{"input_microusd_per_million":0,"cached_input_microusd_per_million":0,"output_microusd_per_million":9007199255000001,"revision":"wide"}}',
    });
    await request({
      op: "settle",
      run: wideModel,
      usage: { input_tokens: 0, output_tokens: 1, cached_tokens: 0 },
    });
    assert.equal(
      (await request({ op: "summary", owner: "wide-model" })).wallet
        .spent_microusd,
      "9007199257",
    );
    const sessionOwner = "维护者",
      sessionId = "会话:一";
    await db
      .prepare("INSERT INTO accounts VALUES(?,'fixture','fixture',0,0)")
      .bind(sessionOwner)
      .run();
    await db
      .prepare(
        "INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('session-maintenance-agent',?,'fixture','{}',0,0)",
      )
      .bind(sessionOwner)
      .run();
    await db
      .prepare(
        "INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES(?,?,'session-maintenance-agent','maintenance-fixture','active','{}','hash',0,0)",
      )
      .bind(sessionId, sessionOwner)
      .run();
    await request({
      op: "reserve",
      owner: sessionOwner,
      runId: "session-active",
    });
    const sessionInput = {
      op: "sessionResources",
      owner: sessionOwner,
      session: sessionId,
      operation: "chat_read:fixture",
      amount: "1000",
    };
    const sessionResources = await request(sessionInput);
    assert.equal(sessionResources.sessionId, sessionId);
    assert.equal(sessionResources.reservedMicrousd, "1000");
    assert.equal(
      JSON.parse(sessionResources.resourcePricingJson).version,
      "test",
    );
    assert.deepEqual(await request(sessionInput), sessionResources);
    const sessionRow = await db
      .prepare(
        "SELECT session_id,idempotency_key,request_hash,created_at FROM usage_reservations WHERE id=?",
      )
      .bind(sessionInput.operation)
      .first();
    assert.equal(sessionRow.session_id, sessionId);
    assert.equal(sessionRow.idempotency_key, "maintenance:chat_read:fixture");
    assert.equal(
      sessionRow.request_hash,
      `${Buffer.byteLength(sessionOwner)}:${sessionOwner}:${Buffer.byteLength(sessionId)}:${sessionId}:${sessionInput.operation}`,
    );
    assert.ok(sessionRow.created_at > 1000000000000);
    assert.equal(
      (
        await db
          .prepare(
            "SELECT COUNT(*) AS count FROM usage_reservations WHERE account_id=? AND idempotency_key LIKE 'run:%'",
          )
          .bind(sessionOwner)
          .first()
      ).count,
      1,
    );
    await requestError(
      { ...sessionInput, session: "another-session" },
      "idempotency_conflict",
    );
    await request({ op: "observed", run: sessionResources });
    await request({ op: "finish", run: sessionResources });
    assert.equal(
      (
        await db
          .prepare(
            "SELECT state,CAST(settled_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=?",
          )
          .bind(sessionInput.operation)
          .first()
      ).amount,
      "1",
    );
    const pending = await request({
      op: "reserve",
      owner: "pending",
      runId: "pending-observation",
    });
    await request({ op: "require", run: pending });
    await requestError(
      { op: "finish", run: pending },
      "resource_reconciliation_pending",
    );
    await request({ op: "observed", run: pending });
    await request({ op: "finish", run: pending });
    await request({ op: "finish", run: pending });
    assert.equal(
      (await request({ op: "summary", owner: "pending" })).wallet
        .reserved_microusd,
      "1500",
    );
  } finally {
    await mf.dispose();
  }
});
