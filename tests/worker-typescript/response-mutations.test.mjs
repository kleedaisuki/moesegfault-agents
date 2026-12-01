import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd(), rust = path.resolve(process.env.RUST_WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');
const hasRust = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rust, name)));

test('Responses cancellation and deletion preserve background, retention and pending-call boundaries', { timeout: 90000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/response-mutations-')), seed = path.join(directory, 'seed.mjs'), native = path.join(directory, 'native.mjs');
  await build({ stdin: { resolveDir: root, contents: `import {writeChunkJson} from './apps/worker/src/persistence.ts'; export class Session {constructor(state){this.state=state}async fetch(req){const {state,old,current}=await req.json();await writeChunkJson(this.state.storage,'session.v1',state);await writeChunkJson(this.state.storage,'response:'+old.id,old);await writeChunkJson(this.state.storage,'typescript.response:'+current.id,current);return Response.json({ok:true});}}export default{fetch(){return new Response('fixture')}};` }, outfile: seed, bundle: true, format: 'esm', platform: 'browser' });
  const assets = staticWorkerAssets({ data: true });
  await build({ entryPoints: ['apps/worker/src/index.ts'], outfile: native, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  const nativeModules = [{ type: 'ESModule', path: native }, ...await assets.modules(directory)];
  const versions = [['typescript', { modulesRoot: directory, modules: nativeModules }]];
  if (hasRust) versions.unshift(['rust', { modulesRoot: rust, modules: [{ type: 'ESModule', path: path.join(rust, 'worker/shim.mjs') }, { type: 'ESModule', path: path.join(rust, 'index.js') }, { type: 'CompiledWasm', path: path.join(rust, 'index_bg.wasm') }] }]);
  const deployment = JSON.parse(await readFile(path.join(root, 'wrangler.jsonc'), 'utf8'));
  const migrations = (await Promise.all((await readdir(path.join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort().map(name => readFile(path.join(root, 'migrations', name), 'utf8')))).join('\n');
  const parsed = spawnSync('python3', ['-c', 'import sqlite3,json,sys\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nprint(json.dumps(out))'], { input: migrations, encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
  const results = new Map(), at = Date.now();
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  for (const [version, modules] of versions) {
    let providerCalls = 0, release;
    let providerPending = new Promise(resolve => { release = resolve; });
    const options = { name: 'response-mutations', compatibilityDate: '2026-10-23', resourcePersistencePath: path.join(directory, version),
      durableObjects: { SESSIONS: { className: 'Session', useSQLite: true } }, d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
      ratelimits: Object.fromEntries(['INGRESS','ACCOUNT','MUTATION'].map((name,index)=>[`${name}_RATE_LIMITER`,{namespace_id:`${index+1}`,simple:{limit:1000,period:60}}])),
      bindings: { ENVIRONMENT: 'test', OPENROUTER_API_KEY: 'synthetic', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url'),
        APP_ORIGIN: 'https://agents.test', ALLOWED_ORIGIN: 'https://agents.test',
        BILLING_PRODUCT_ID: 'agents', BILLING_MODE: 'test', DEFAULT_PROVIDER: 'openrouter', DEFAULT_MODEL: 'test-model',
        RUN_RESOURCE_RESERVATION_MICROUSD: '20000',
        MODEL_REGISTRY_JSON: JSON.stringify([{provider:'openrouter',model:'test-model',context_window:10000,max_output_tokens:100}]),
        RESOURCE_PRICING_JSON: deployment.env.staging.vars.RESOURCE_PRICING_JSON, FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000',
        MODEL_PRICING_JSON: JSON.stringify({ 'openrouter/test-model': { input_microusd_per_million: 1000000, cached_input_microusd_per_million: 1000000, output_microusd_per_million: 1000000, revision: 'fixture' } }) },
      outboundService: async req => { assert.equal(req.url, 'https://openrouter.ai/api/v1/chat/completions'); providerCalls++; await providerPending;
        return new Response('data: '+JSON.stringify({id:'paid-provider',model:'test-model',choices:[{index:0,delta:{role:'assistant',content:'Known paid answer'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15,cost:0.000015,cache_creation_input_tokens:0,prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0},completion_tokens_details:{reasoning_tokens:0}}})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}}); } };
    const mf = new Miniflare(convertV4MiniflareOptions({ ...options, modulesRoot: directory, modules: [{ type: 'ESModule', path: seed }] }));
    t.after(() => mf.dispose());
    let db = await mf.getD1Database('DB'); const statements = JSON.parse(parsed.stdout);
    for (let start = 0; start < statements.length; start += 50) await db.batch(statements.slice(start, start + 50).map(sql => db.prepare(sql)));
    await db.batch([db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('owner','https://identity.test','owner',0,0)"), db.prepare("INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES('owner',100000000,0)")]);
    const pinned = { agent_revision: 1, model: { provider: 'openrouter', model: 'test-model', context_window: 10000, max_output_tokens: 100 }, instructions: 'Policy', tools: [], skills: [], workspace: false, compaction_percent: 80 };
    const { createHash } = await import('node:crypto');
    const pinHash = createHash('sha256').update(JSON.stringify(canonical(pinned))).digest('hex');
    const apiKey='mag_response_mutations_synthetic';
    await db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at,last_used_at) VALUES('mutation-key','owner','fixture',?,'mag_mutation',?,?)").bind(createHash('sha256').update(apiKey).digest('base64url'),Math.floor(at/1000),Math.floor(at/1000)).run();
    await db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent','owner','fixture',?,0,0)").bind(JSON.stringify({id:'agent',revision:1,name:'fixture',...pinned})).run();
    const examples = [
      { name: 'foreground', status: 'completed', background: false }, { name: 'background', status: 'completed', background: true },
      { name: 'unretained', status: 'completed', background: true, store: false }, { name: 'active', status: 'in_progress', background: true },
      { name: 'active_private', status: 'in_progress', background: true, store: false },
      { name: 'pending', status: 'completed', background: true, pending: true }, { name: 'deletable', status: 'completed', background: true },
      { name: 'live', status: 'idle', background: true }, { name: 'live_foreground', status: 'idle', background: false },
      { name: 'cold_cancel', status: 'in_progress', background: true, cold: true },
    ];
    const records = new Map();
    for (const example of examples) {
      const id = 'session_' + example.name, responseId = 'resp_' + example.name;
      const record = { id, owner_id: 'owner', agent_id: 'agent', status: 'idle', runtime_profile: 'basic1g', created_at_ms: at, last_input_at_ms: at, input_revision: 1, workspace_snapshot: null, pinned };
      const old = { id: responseId, request: { model: 'agent', input: 'Private source', instructions: 'Private instruction', metadata: { private: 'value' }, background: example.background, store: example.store ?? true },
        created_at: Math.floor(at / 1000), completed_at: example.status === 'completed' ? Math.floor(at / 1000) : null, status: example.status, error: null, incomplete_reason: null,
        output: [], input_items: [], events: [], next_sequence: 0, reserved_sequence_end: 65552, awaiting_calls: [], stream_item: null, cancel_requested: false,
        usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, total_tokens: 0, reported: false }, attachments: [] };
      const current = { ...old, messages: [], usage: null, request_hash: '', run_id: responseId };
      const ns = await mf.getDurableObjectNamespace('SESSIONS'), doId = ns.idFromName('owner:' + id);
      const state={record,messages:[{role:'system',content:'Policy'}],journal_count:0,response_head:example.name.startsWith('live')?null:responseId,pending_client_tools:example.pending?[{id:'pending_call',type:'function',function:{name:'client',arguments:'{}'}}]:[]};
      if(example.cold){
        record.status='running';old.cancel_requested=true;current.cancel_requested=true;current.provider_pending=true;
        current.run_resource={id:responseId,owner:'owner',sessionId:id,runId:responseId,reservedMicrousd:'20000'};
        state.run=version==='rust'?{id:responseId,round:0,admitted:true,total:old.usage,pending_completion:null,started_at_ms:at,worker_duration_ms:1,worker_attached:false,provider_in_flight:true,response:old}:{id:responseId,response_id:responseId,provider_in_flight:true};
      }
      await ns.get(doId).fetch('https://session/seed', { method: 'POST', body: JSON.stringify({ state, old, current }) });
      await db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,runtime_profile,created_at,last_input_at) VALUES(?,'owner','agent',?,'active',?,?,'basic1g',?,?)").bind(id, doId.toString(), JSON.stringify(record), pinHash, at, at).run();
      await db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,'owner',?,'agent','mutation-fixture',?)").bind(responseId,id,at).run();
      if(example.cold){
        const completionId='completion_'+createHash('sha256').update(JSON.stringify(['owner',responseId,'round:0'])).digest('hex');
        await db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner',?,?,?,20000,'reserved',?,?)").bind(responseId,id,'run:'+responseId,'original-cold-cancel',Math.floor(at/1000),Math.floor(at/1000)).run();
        await db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner',?,?,?,150,'reserved',?,?)").bind(completionId,id,'completion:'+responseId+':round:0',JSON.stringify({model:pinned.model,input_upper_bound:1000,price:{input_microusd_per_million:1000000,cached_input_microusd_per_million:1000000,output_microusd_per_million:1000000,revision:'original'}}),Math.floor(at/1000),Math.floor(at/1000)).run();
        records.set('cold_hold',{completionId});
      }
      records.set(example.name, { record, responseId });
    }
    await mf.setOptions(convertV4MiniflareOptions({ ...options, ...modules })); db = await mf.getD1Database('DB');
    async function request(name, method, suffix = '', body) {
      const { record, responseId } = records.get(name), ns = await mf.getDurableObjectNamespace('SESSIONS');
      const reply = await ns.get(ns.idFromName('owner:' + record.id)).fetch(`https://session/responses/${responseId}${suffix}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: reply.status, value: await reply.json() };
    }
    const observed = {};
    observed.methods=[];
    for(const [method,suffix]of [['POST',''],['GET','/cancel'],['PUT','/cancel'],['POST','/cancel?bad=1'],['DELETE','?bad=1'],['POST','/cancel?']]){
      const reply=await mf.dispatchFetch('https://agents.test/v1/responses/resp_background'+suffix,{method,headers:{Authorization:`Bearer ${apiKey}`}});
      observed.methods.push({status:reply.status,value:await reply.json()});
    }
    for (const name of ['foreground', 'background', 'unretained', 'active', 'active_private']) observed[name] = await request(name, 'POST', '/cancel', { ignored: 'body' });
    observed.activeDelete = await request('active', 'DELETE');
    observed.unretainedDelete = await request('unretained', 'DELETE');
    observed.pendingDelete = await request('pending', 'DELETE');
    observed.deleted = await request('deletable', 'DELETE', '', { ignored: true });
    observed.deletedGet = await request('deletable', 'GET');
    assert.equal(observed.foreground.status, 400); assert.equal(observed.foreground.value.error.code, 'response_not_background');
    assert.equal(observed.background.status, 200); assert.equal(observed.background.value.status, 'completed');
    assert.equal(observed.unretained.status, 404); assert.equal(observed.active.value.status, 'in_progress');
    assert.equal(observed.activeDelete.status, 409); assert.equal(observed.pendingDelete.status, 409);
    assert.equal(observed.pendingDelete.value.error.code, 'client_tool_outputs_required');
    assert.equal(observed.deleted.status, 200); assert.equal(observed.deletedGet.status, 404);
    assert.equal(providerCalls, 0);
    let cold;
    for(let attempt=0;attempt<150;attempt++){
      cold=await request('cold_cancel','GET');
      if(cold.value.status==='cancelled')break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(cold.status,200);assert.equal(cold.value.status,'cancelled',JSON.stringify(cold));assert.equal(cold.value.error,null);assert.equal(cold.value.agents_cancel_requested,true);
    assert.equal(await db.prepare("SELECT state FROM usage_reservations WHERE id=?").bind(records.get('cold_hold').completionId).first('state'),'reserved');
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE resource='model'").first('n'),0);assert.equal(providerCalls,0);
    observed.cold={...cold,value:{...cold.value,completed_at:0}};
    results.set(version, observed);

    const { record, responseId } = records.get('live'), ns = await mf.getDurableObjectNamespace('SESSIONS'), actor = ns.get(ns.idFromName('owner:' + record.id));
    // Both originals accept background work through the actual create envelope.
    const created = await actor.fetch(version === 'rust' ? 'https://session/responses' : 'https://session/responses/create', { method: 'POST', body: JSON.stringify({ response_id: 'resp_live_actual', request_hash: 'live-fixture', request: { model: 'agent', input: 'Hello', background: true } }) });
    assert.equal(created.status, 200, await created.clone().text());
    for (let attempt = 0; providerCalls === 0 && attempt < 150; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(providerCalls, 1);
    const cancelled = await actor.fetch('https://session/responses/resp_live_actual/cancel', { method: 'POST', body: '{}' });
    const acceptance = await cancelled.json(); assert.equal(cancelled.status, 200, JSON.stringify(acceptance));
    assert.equal(acceptance.status, 'in_progress'); assert.equal(acceptance.agents_cancel_requested, true);
    release();
    let finished;
    for (let attempt = 0; attempt < 150; attempt++) {
      finished = await (await actor.fetch('https://session/responses/resp_live_actual')).json();
      if (finished.status === 'cancelled') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(finished.status, 'cancelled', JSON.stringify(finished));
    assert.equal(finished.output[0].content[0].text, 'Known paid answer'); assert.equal(finished.usage.input_tokens, 10);
    assert.equal(providerCalls, 1); assert.equal(await db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE resource='model'").first('n'), 1);
    const replay=await actor.fetch('https://session/responses/resp_live_actual/events?include_obfuscation=false');
    const events=(await replay.text()).split('\n\n').flatMap(frame=>frame.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))));
    const terminal=events.at(-1);assert.equal(terminal.type,'error');assert.equal(terminal.code,'response_cancelled');
    assert.ok(!events.some(event=>event.type==='response.cancelled'));
    const repeat=await actor.fetch('https://session/responses/resp_live_actual/cancel',{method:'POST'});
    assert.deepEqual(await repeat.json(),finished);
    providerPending=new Promise(resolve=>{release=resolve;});
    const foregroundRecord=records.get('live_foreground').record, foreground=ns.get(ns.idFromName('owner:'+foregroundRecord.id));
    const foregroundStream=await foreground.fetch(version==='rust'?'https://session/responses':'https://session/responses/create',{method:'POST',body:JSON.stringify({response_id:'resp_live_foreground_actual',request_hash:'foreground-fixture',request:{model:'agent',input:'Hello',background:false,stream:true}})});
    assert.equal(foregroundStream.status,200);
    for(let attempt=0;providerCalls<2&&attempt<150;attempt++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(providerCalls,2);
    const forbidden=await foreground.fetch('https://session/responses/resp_live_foreground_actual/cancel',{method:'POST'});
    assert.equal(forbidden.status,400);assert.equal((await forbidden.json()).error.code,'response_not_background');
    release();await foregroundStream.text();
    const untouched=await(await foreground.fetch('https://session/responses/resp_live_foreground_actual')).json();
    assert.equal(untouched.status,'completed');assert.ok(!untouched.agents_cancel_requested);assert.equal(providerCalls,2);
    await mf.dispose();
  }
  if (hasRust) assert.deepEqual(results.get('typescript'), results.get('rust'));
});
