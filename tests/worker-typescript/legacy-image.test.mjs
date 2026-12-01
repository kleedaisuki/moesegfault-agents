import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
import { hostedImagePng, hostedImageProfile } from '../worker/hosted-image-journey.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const owner = 'legacy-image-owner', session = 'legacy-image-session';
async function migrations(db) {
  for (const filename of (await readdir(path.join(root, 'migrations'))).filter(v => v.endsWith('.sql')).sort()) {
    const source = await readFile(path.join(root, 'migrations', filename), 'utf8');
    const parsed = spawnSync('python3', ['-c', 'import sys,sqlite3,json\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'], { input: source, encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr); await db.batch(JSON.parse(parsed.stdout).map(sql => db.prepare(sql)));
  }
}
function seal(key, aad, bytes) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([Buffer.from([1]), iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}
test('real legacy image manifests recover encrypted paid receipts without repeating generation', { timeout: 60000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/legacy-image-')), entry = path.join(directory, 'index.js'), key = randomBytes(32);
  const config = JSON.parse(await readFile(path.join(root, 'wrangler.jsonc'), 'utf8'));
  const fixtureAssets = staticWorkerAssets();
  await build({ stdin: { resolveDir: root, contents: `
    import {recoverLegacyImage,hydrateImageItems,finishImageDeliveries,cleanupImageReceipts,legacyImageExecutionKey} from './apps/worker/src/tools/image.ts';
    import {readChunkJson,writeChunkJson} from './apps/worker/src/persistence.ts';
    export class Probe {
      constructor(state,env){this.state=state;this.env=env}
      async fetch(req){const input=await req.json();if(input.cleanup){await cleanupImageReceipts(this.env);return Response.json({ok:true})}const source='hosted:image:'+input.execution;
        if(input.seed){await writeChunkJson(this.state.storage,source,input.seed);return Response.json({ok:true})}
        const before=await readChunkJson(this.state.storage,source);
        const context={env:this.env,owner:'${owner}',sessionId:'${session}',agent:{},state:this.state};
        try{const result=await recoverLegacyImage(context,input.execution,input.response);const items=await hydrateImageItems(this.env,'${owner}',result.items,{original:input.original??false});if(input.original)await finishImageDeliveries(this.env,'${owner}',result.items);return Response.json({result:{...result,items},source_unchanged:JSON.stringify(before)===JSON.stringify(await readChunkJson(this.state.storage,source))})}
        catch(error){return Response.json({error:error.code??error.message},{status:500})}
      }
    }
    export default{fetch(req,env){return env.PROBE.get(env.PROBE.idFromName('legacy-image')).fetch(req)}};
  ` }, outfile: entry, bundle: true, platform: 'browser', format: 'esm', external: ['cloudflare:*'], loader: { '.gz': 'binary' }, plugins: [fixtureAssets.plugin] });
  const oldTemp = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = directory;
  t.after(() => { for (const [name, value] of Object.entries(oldTemp)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  let outbound = 0;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: entry }, ...await fixtureAssets.modules(directory)], modulesRoot: directory, compatibilityDate: '2026-10-23', d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'], durableObjects: { PROBE: { className: 'Probe', useSQLite: true } }, bindings: { DATA_ENCRYPTION_KEY: key.toString('base64url'), RESOURCE_PRICING_JSON: config.env.staging.vars.RESOURCE_PRICING_JSON, RUN_RESOURCE_RESERVATION_MICROUSD: '20000', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000' }, outboundService: async () => { outbound++; throw new Error('Legacy recovery must not dispatch any provider operation'); } }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB'); await migrations(db);
  await db.batch([db.prepare('INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?,?,?,?,?)').bind(owner, 'https://identity.test', owner, 0, 0), db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,?,0)').bind(owner, 10000000), db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('legacy-agent',?,'legacy','{}',0,0)").bind(owner), db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES(?,?,'legacy-agent','legacy-do','active','{}','hash',0,0)").bind(session, owner)]);
  async function probe(input, expected = 200) { const response = await mf.dispatchFetch('https://legacy.test/', { method: 'POST', body: JSON.stringify(input) }); const text = await response.text(); assert.equal(response.status, expected, text); return JSON.parse(text); }
  async function manifest(execution, knownReceipt = true, multichunk = false, rejection = false) {
    const digest = hash(`legacy-digest:${execution}`), admitted = Date.now() - 1000;
    const budget = { service: 'seedream5', platform_funded: true, ceiling_microusd: 18000, price_revision: 'seedream-catalog-2026-10-25' };
    const hold = { id: `tool_${hash(JSON.stringify([owner, execution, budget.service]))}`, owner, session, operation: execution, request_digest: digest, admitted_at_ms: admitted, budget };
    const requestHash = hash(JSON.stringify([owner, session, execution, digest, admitted, budget]));
    await db.prepare("INSERT INTO usage_reservations(id,account_id,idempotency_key,request_hash,session_id,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,?,18000,'reserved',?,?)").bind(hold.id, owner, `tool:seedream5:${execution}`, requestHash, session, Math.floor(admitted / 1000), Math.floor(admitted / 1000)).run();
    const replies = [];
    if (knownReceipt) {
      let payload = { id: 'legacy-known-provider', data: [{ b64_json: hostedImagePng, media_type: 'image/png' }], usage: { cost: 0.018 } };
      if (rejection) payload = { error: { code: 400, message: 'synthetic provider rejection' } };
      if (multichunk) { payload.padding = ''; const prefix = JSON.stringify(payload).slice(0, -2); payload.padding = 'x'.repeat(1024 * 1024 - 1 - Buffer.byteLength(prefix)) + '😀'; }
      const body = Buffer.from(JSON.stringify(payload));
      const meta = { status: rejection ? 400 : 200, content_type: 'application/json', request_id: 'legacy-known-provider', generation_id: null, duration_ms: 123, stage: 'body_received' };
      const receipt = { version: 1, owner_sha256: hash(owner), operation_sha256: hash(execution), sha256: hash(body), bytes: body.length, chunks: Math.ceil(body.length / (1024 * 1024)), meta };
      const base = `provider-response-receipts/v1/${receipt.owner_sha256}/${receipt.operation_sha256}/${receipt.sha256}/${hash(JSON.stringify(receipt))}`;
      let ciphertextBytes = 0;
      for (let index = 0; index < receipt.chunks; index++) { const chunk = body.subarray(index * 1024 * 1024, (index + 1) * 1024 * 1024); const ciphertext = seal(key, `${base}:chunk:${index}:${chunk.length}`, chunk); ciphertextBytes += ciphertext.length; await (await mf.getR2Bucket('WORKSPACES')).put(`${base}/${String(index).padStart(2, '0')}`, ciphertext); }
      replies.push({ sequence: 0, receipt, complete: true, event_stream: false, expected_format: 'png', requested_size: null, observation: { upstream_status: 200, received_bytes: body.length } });
      await db.prepare("INSERT INTO provider_response_operations(account_id,operation_id,session_id,response_id,max_frames,capacity_bytes,state,updated_at_ms) VALUES(?,?,?,NULL,1,33554432,'reserved',?)").bind(owner, execution, session, Date.now()).run();
      await db.prepare('INSERT INTO provider_response_frames(account_id,operation_id,receipt_id,descriptor_json,storage_bytes) VALUES(?,?,?,?,?)').bind(owner, execution, hash(JSON.stringify(receipt)), JSON.stringify(receipt), ciphertextBytes).run();
    }
    return { digest, admitted_at_ms: admitted, profile: hostedImageProfile.profiles[0], hold, dispatched: true, slots: [{ partial: null, capacity_key: `image:${hash(execution)}:final`, reserved: true, released: false, candidate: null, blob: null, io_attempt: 0, recovery_checked: false, published: false }], known: null, remote: null, usage: null, settled: false, failure: null, result: null, provider_replies: replies, provider_io_attempt: 0, provider_capacity_reserved: knownReceipt };
  }
  await t.test('known original AES-GCM receipt keeps original financial identity and canonical item', async () => {
    const execution = '10:legacy-run:0:11:legacy-call', response = 'resp_legacy_known', seed = await manifest(execution);
    await probe({ execution, seed });
    const recovered = await probe({ execution, response, original: true }); assert.ok(recovered.source_unchanged);
    const item = recovered.result.items[0]; assert.equal(item.id, `hosted_${hash(execution)}`); assert.equal(item.status, 'completed'); assert.equal(item.result, hostedImagePng); assert.equal(JSON.parse(recovered.result.output).status, 'completed');
    const row = await db.prepare('SELECT state,CAST(settled_microusd AS TEXT) amount FROM usage_reservations WHERE id=?').bind(seed.hold.id).first(); assert.deepEqual(row, { state: 'settled', amount: '18000' });
    const replay = await probe({ execution, response }); assert.equal(replay.result.items[0].result, hostedImagePng); assert.equal((await db.prepare('SELECT COUNT(*) count FROM usage_ledger WHERE reservation_id=?').bind(seed.hold.id).first()).count, 1); assert.equal(outbound, 0);
  });
  await t.test('legacy multi-chunk UTF-8 bodies authenticate before joining and parse across a split emoji', async () => {
    const execution = '10:legacy-run:2:10:multi-call', response = 'resp_legacy_multichunk', seed = await manifest(execution, true, true);
    assert.equal(seed.provider_replies[0].receipt.chunks, 2);
    await probe({ execution, seed }); const recovered = await probe({ execution, response, original: true });
    assert.ok(recovered.source_unchanged); assert.equal(recovered.result.items[0].result, hostedImagePng); assert.equal(outbound, 0);
    assert.equal((await db.prepare('SELECT CAST(settled_microusd AS TEXT) amount FROM usage_reservations WHERE id=?').bind(seed.hold.id).first()).amount, '18000');
  });
  await t.test('foreign receipt identity cannot be read or charged under another operation', async () => {
    const execution = '10:legacy-run:3:12:foreign-call', seed = await manifest(execution);
    seed.provider_replies[0].receipt.owner_sha256 = '0'.repeat(64);
    await probe({ execution, seed }); const rejected = await probe({ execution, response: 'resp_legacy_foreign' }, 500);
    assert.equal(rejected.error, 'provider_receipt_identity_mismatch'); assert.equal(outbound, 0);
    assert.equal((await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(seed.hold.id).first()).state, 'reserved');
  });
  await t.test('an original authenticated OpenRouter rejection receipt settles zero without dispatch', async () => {
    const execution = '10:legacy-run:5:11:reject-call', response = 'resp_legacy_rejected', seed = await manifest(execution, true, false, true);
    await probe({ execution, seed }); const recovered = await probe({ execution, response });
    assert.ok(recovered.source_unchanged); assert.equal(recovered.result.items[0].status, 'failed'); assert.equal(JSON.parse(recovered.result.output).outcome_unknown, false);
    const row = await db.prepare('SELECT state,CAST(settled_microusd AS TEXT) amount FROM usage_reservations WHERE id=?').bind(seed.hold.id).first(); assert.deepEqual(row, { state: 'settled', amount: '0' });
    assert.equal((await db.prepare('SELECT quantity FROM usage_ledger WHERE reservation_id=?').bind(seed.hold.id).first()).quantity, 0); assert.equal(outbound, 0);
  });
  await t.test('a never-dispatched legacy operation releases only its proven unused hold', async () => {
    const execution = '10:legacy-run:4:12:cancel-call', seed = await manifest(execution, false);
    seed.dispatched = false; seed.failure = 'image_cancelled';
    await probe({ execution, seed }); const recovered = await probe({ execution, response: 'resp_legacy_cancelled' });
    assert.equal(JSON.parse(recovered.result.output).outcome_unknown, false);
    assert.equal((await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(seed.hold.id).first()).state, 'released'); assert.equal(outbound, 0);
  });
  await t.test('unknown legacy dispatch leaves its original hold and durable failure unchanged', async () => {
    const execution = '10:legacy-run:1:12:unknown-call', response = 'resp_legacy_unknown', seed = await manifest(execution, false);
    await probe({ execution, seed });
    const recovered = await probe({ execution, response }); assert.ok(recovered.source_unchanged); assert.equal(recovered.result.items[0].status, 'failed'); assert.equal(JSON.parse(recovered.result.output).outcome_unknown, true);
    const replay = await probe({ execution, response }); assert.deepEqual(replay.result, recovered.result); assert.equal((await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(seed.hold.id).first()).state, 'reserved'); assert.equal(outbound, 0);
  });
  await t.test('published legacy receipt chunks are collected through their original namespace', async () => {
    const row = await db.prepare("SELECT operation_id FROM provider_response_operations WHERE account_id=? AND state='diagnostic' ORDER BY operation_id LIMIT 1").bind(owner).first(); assert.ok(row);
    const frames = (await db.prepare('SELECT descriptor_json FROM provider_response_frames WHERE account_id=? AND operation_id=?').bind(owner, row.operation_id).all()).results;
    const objects = [];
    for (const frame of frames) { const descriptor = JSON.parse(frame.descriptor_json), base = `provider-response-receipts/v1/${descriptor.owner_sha256}/${descriptor.operation_sha256}/${descriptor.sha256}/${hash(JSON.stringify(descriptor))}`; for (let n=0;n<descriptor.chunks;n++) objects.push(`${base}/${String(n).padStart(2,'0')}`); }
    await db.prepare("UPDATE provider_response_operations SET expires_at_ms=? WHERE account_id=? AND operation_id=? AND state='diagnostic'").bind(Date.now()-1, owner, row.operation_id).run(); await probe({cleanup:true});
    assert.equal((await db.prepare('SELECT state FROM provider_response_operations WHERE account_id=? AND operation_id=?').bind(owner,row.operation_id).first()).state,'released');
    for (const key of objects) assert.equal(await (await mf.getR2Bucket('WORKSPACES')).head(key),null);
    assert.equal(outbound,0);
  });

});
