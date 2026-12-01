import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { nativeWorkerModules, staticWorkerAssets } from './bundle.mjs';
import { createIdentityFixture } from '../worker/auth-journey.mjs';

import {hostedImageProfile,hostedImagePng} from '../worker/hosted-image-journey.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const nativeEntry = path.resolve(root, '.temp/legacy-image-terminal-bundle/index.mjs');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'openrouter', model: 'test-model', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

for(const cutoff of ['before_clear','after_clear']) test('actual Rust terminal image cutoff '+cutoff+' transfers original execution holders only after RunState clear', {
  timeout: 90000,
  skip: artifactAvailable ? false : 'Set RUST_WORKER_BUILD_DIR to a compiled legacy Worker artifact to exercise the language migration',
}, async t => {
  await mkdir(path.dirname(nativeEntry),{recursive:true});
  const nativeAssets=staticWorkerAssets({data:true});
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as RealSession}from'./apps/worker/src/index.ts';import{readChunkJson,writeChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends RealSession{constructor(state,env){const storage=new Proxy(state.storage,{get(target,key){if(key==='put')return async(...args)=>{const result=await target.put(...args);if(/^legacy:image-handoff-state:[^:]+$/.test(args[0])){const handoff=await readChunkJson(target,args[0]);if(handoff?.operations?.some(operation=>operation.attempt>0)){const data=await readChunkJson(target,'session.v1');if(data.run)throw Error('Image transfer preceded authoritative run clear');await target.put('fixture:image-after-clear',true)}if(env.IMAGE_HANDOFF_TEST_FAULT==='after_transfer'&&handoff?.operations?.some(operation=>operation.transferred&&!operation.finished))throw Error('Injected process loss after transfer receipt publication')}return result};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});const facade=new Proxy(state,{get(target,key){if(key==='storage')return storage;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});super(facade,env);this.storage=state.storage}async fetch(req){const url=new URL(req.url);if(url.pathname==='/__inspect'){const response=url.searchParams.get('response'),execution=url.searchParams.get('execution');return Response.json({after_clear:await this.storage.get('fixture:image-after-clear'),state:await readChunkJson(this.storage,'session.v1'),original:await readChunkJson(this.storage,'response:'+response),manifest:await readChunkJson(this.storage,'hosted:image:'+execution),adoption:await readChunkJson(this.storage,'legacy:terminal-adoption:'+response),handoff:await readChunkJson(this.storage,'legacy:image-handoff-state:'+response)})}return super.fetch(req)}}export default worker;`},outfile:nativeEntry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[nativeAssets.plugin]});
  for(const module of await nativeAssets.modules(path.dirname(nativeEntry)))await writeFile(module.path,module.contents);
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/worker-language-migration-'));
  const previousTemp = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = directory;
  t.after(() => {
    for (const [name, value] of Object.entries(previousTemp)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const identity = createIdentityFixture();
  const encryptionKey = randomBytes(32).toString('base64url');
  const deployment = JSON.parse(await readFile(path.join(root, 'wrangler.jsonc'), 'utf8'));
  const calls = [];let imageCalls=0;
  const common = {
    name: 'language-migration-worker',
    compatibilityDate: '2026-10-23', compatibilityFlags: ['enable_request_signal'],
    resourcePersistencePath: path.join(directory, 'storage'),
    d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
    durableObjects: Object.fromEntries([
      ['SESSIONS', 'Session'], ['SESSION_4G', 'Session4G'], ['AUTH_SESSIONS', 'AuthSession'],
      ['CONVERSATION_STATE', 'ConversationState'], ['MODEL_OPERATIONS', 'ModelOperation'], ['FILE_INGEST', 'FileIngest'],
    ].map(([name, className]) => [name, { className, useSQLite: true }])),
    ratelimits: Object.fromEntries(['INGRESS', 'ACCOUNT', 'MUTATION'].map((name, index) => [`${name}_RATE_LIMITER`, { namespace_id: `${index + 1}`, simple: { limit: 1000, period: 60 } }])),
    bindings: {
      HOSTED_TOOL_RUNTIMES:'image_generation',HOSTED_TOOL_CAPABILITIES_JSON:JSON.stringify({version:1,platform_images:true,platform_search:false,file_search:false,container_memory:null,available_container_profiles:[],code_network_disabled:false,code_network_allowlist:false}),IMAGE_GENERATION_PROFILE_JSON:JSON.stringify(hostedImageProfile),ENVIRONMENT: 'test', APP_ORIGIN: origin, ALLOWED_ORIGIN: origin, DATA_ENCRYPTION_KEY: encryptionKey,
      IDENTITY_ISSUER: 'https://identity.test', IDENTITY_WEB_CLIENT_ID: 'test-dashboard', IDENTITY_NATIVE_CLIENT_ID: 'test-native',
      IDENTITY_REDIRECT_URI: `${origin}/auth/callback`, IDENTITY_NATIVE_REDIRECT_URI: 'http://127.0.0.1/callback',
      IDENTITY_CLIENT_PRIVATE_JWK: JSON.stringify(identity.privateJwk), BILLING_PRODUCT_ID: 'agents', BILLING_MODE: 'test',
      DEFAULT_PROVIDER: model.provider, DEFAULT_MODEL: model.model, MODEL_REGISTRY_JSON: JSON.stringify([model]),
      RESOURCE_PRICING_JSON: deployment.env.staging.vars.RESOURCE_PRICING_JSON,
      MODEL_PRICING_JSON: JSON.stringify({ 'openrouter/test-model': { input_microusd_per_million: 300000, cached_input_microusd_per_million: 6000, output_microusd_per_million: 1200000, revision: 'language-migration' } }),
      OPENROUTER_API_KEY: 'synthetic-migration-provider-key', RUN_RESOURCE_RESERVATION_MICROUSD: '20000', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000',
    },
    outboundService: async request => {
      if (request.url === 'https://identity.test/token' || request.url === 'https://identity.test/revoke') return identity.handle(request);
      if (request.url === 'https://identity.test/jwks') return Response.json(identity.jwks);
      if (request.url === 'https://identity.test/.well-known/openid-configuration') return Response.json({
        issuer: 'https://identity.test', authorization_endpoint: 'https://identity.test/authorize', token_endpoint: 'https://identity.test/token',
        jwks_uri: 'https://identity.test/jwks', revocation_endpoint: 'https://identity.test/revoke', end_session_endpoint: 'https://identity.test/logout',
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      });
      if(request.url==='https://openrouter.ai/api/v1/images'){imageCalls++;assert.equal(imageCalls,1);return Response.json({id:'image-provider-known',data:[{b64_json:hostedImagePng,media_type:'image/png'}],usage:{cost:0.018}})}
      assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(request.headers.get('Authorization'), 'Bearer synthetic-migration-provider-key');
      const input = await request.json();
      calls.push(input);
      assert.equal(input.stream, true);
      assert.ok(calls.length <= 4, 'A language cutover or original-key replay must never buy another model action');
      const wantsTime=calls.length===1;
      const content=wantsTime?'':calls.length===2?'The retained Time result has been consumed exactly once.':'Successor consumes the original closed Time history.';
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta: wantsTime ? {role:'assistant',tool_calls:[{index:0,id:'call_image',type:'function',function:{name:'__agents_image_generation',arguments:JSON.stringify({prompt:'A small picture.'})}}]} : { role: 'assistant', content }, finish_reason: wantsTime ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  const wrapped=path.join(directory,'rust-wrapped.mjs'),originalJs=path.join(directory,'rust-original.mjs');
  await writeFile(originalJs,await readFile(path.join(rustBuild,'index.js')));
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as OriginalSession}from'./rust-original.mjs';import{readChunkJson,writeChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./rust-original.mjs';export class Session{constructor(state,env){this.storage=state.storage;this.armed=false;this.stopped=false;this.phase='closed';const storage=new Proxy(state.storage,{get:(target,key)=>{if(key==='put')return async(...args)=>{const result=await target.put(...args);if(args[0]==='session.v1'&&this.armed&&!this.stopped){const data=await readChunkJson(target,'session.v1');if(this.phase==='dispatch'?data.run?.tool_dispatches?.length&&!data.run?.terminal:data.run?.terminal&&data.run?.ended_at_ms!=null){this.stopped=true;await target.put('fixture:captured-terminal',data.run.id);await new Promise(()=>{});}}return result};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});const facade=new Proxy(state,{get(target,key){if(key==='storage')return storage;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});this.original=new OriginalSession(facade,env);}fetch(req){const path=new URL(req.url).pathname;if(path==='/__arm'){this.phase=new URL(req.url).searchParams.get('phase')??'closed';this.armed=true;return new Response(null,{status:204})}if(path==='/__canonical_clear')return this.seedClosed(req);if(path==='/__snapshot')return this.snapshot();return this.original.fetch(req)}alarm(){return this.original.alarm()}async seedClosed(req){const {state,response}=await req.json();await writeChunkJson(this.storage,'response:'+response.id,response);await writeChunkJson(this.storage,'session.v1',state);return new Response(null,{status:204})}async snapshot(){const data=await readChunkJson(this.storage,'session.v1');return Response.json({captured:await this.storage.get('fixture:captured-terminal'),data,journal:await Promise.all(Array.from({length:data.journal_count??0},(_,index)=>readChunkJson(this.storage,'journal:'+index))),retained:await readChunkJson(this.storage,'response:'+data.run?.response?.id),manifest:await readChunkJson(this.storage,'hosted:image:'+data.run?.response?.image_lifecycle?.operations?.[0]?.plan.execution)})}}export default worker;`},outfile:wrapped,bundle:true,format:'esm',platform:'browser',external:['./rust-original.mjs'],logLevel:'silent'});
  const rustModules=[{type:'ESModule',path:wrapped},{type:'ESModule',path:originalJs},{type:'CompiledWasm',path:path.join(directory,'index_bg.wasm'),contents:await readFile(path.join(rustBuild,'index_bg.wasm'))}];
  const mf = new Miniflare(convertV4MiniflareOptions({ ...common, modulesRoot:directory, modules: rustModules }));
  t.after(() => mf.dispose());
  let db = await mf.getD1Database('DB');
  for (const name of (await readdir(path.join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort()) {
    const parsed = spawnSync(process.env.PYTHON ?? 'python3', ['-c', 'import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))'], { input: await readFile(path.join(root, 'migrations', name), 'utf8'), encoding: 'utf8' });
    assert.equal(parsed.status, 0, `${name}: ${parsed.stderr}`);
    await db.batch(JSON.parse(parsed.stdout).map(statement => db.prepare(statement)));
  }
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('migration-owner','https://identity.test','synthetic',0,0)"),
    db.prepare("INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES('migration-owner',10000000,0)"),
    db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('migration-key','migration-owner','migration',?,'mag_migration',0)").bind(hash(key, 'base64url')),
  ]);
  async function request(method, endpoint, body, expected = 200, extra = {}) {
    const response = await mf.dispatchFetch(`${origin}${endpoint}`, { method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const wire = await response.text();
    assert.equal(response.status, expected, `${method} ${endpoint}: ${wire}`);
    return wire ? JSON.parse(wire) : null;
  }
  const agent=await request('POST','/v1/agents',{name:'Caller terminal migration',instructions:'Pinned Time policy.',model,tools:[],workspace:false,tool_services:{image_generation:{provider:'platform'}}},201);
  const session=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const namespace=await mf.getDurableObjectNamespace('SESSIONS'),stub=namespace.get(namespace.idFromName('migration-owner:'+session.id));
  assert.equal((await stub.fetch('https://session/__arm')).status,204);
  const tools=[{type:'image_generation'}];
  const accepted=await request('POST','/v1/responses',{model:agent.id,input:'Read the registered time tool, then answer.',tools,max_tool_calls:4,background:true},200,{'X-Agents-Session':session.id});
  let captured;
  for(let tries=0;tries<100;tries++){
    captured=await(await stub.fetch('https://session/__snapshot')).json();
    if(captured.captured)break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(captured.captured,'Exact archived Rust must durably reach terminal/end before the injected storage wait');
  await writeFile(path.join(directory,'captured-rust-terminal.json'),JSON.stringify(captured,null,2));
  const run=captured.data.run,operation=run.response.image_lifecycle.operations[0],execution=operation.plan.execution;
  assert.equal(imageCalls,1);assert.equal(calls.length,2);
  assert.equal(run.response.image_lifecycle.prepared,true);assert.equal(operation.transferred,false);assert.equal(operation.finished,false);
  assert.equal(captured.data.image_handoffs.length,1);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM workspace_blob_refs WHERE kind='image-execution' AND response_id=?").bind(run.id).first('n'),1);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM workspace_blob_refs WHERE kind='response-artifact' AND response_id=?").bind(run.id).first('n'),0);
  const cleanupId='image-cleanup:'+hash(JSON.stringify([operation.plan.owner,operation.plan.session,operation.plan.response,execution]));
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(cleanupId).first('state'),'reserved');
  const paid=(await db.prepare("SELECT reservation_id,event_key,CAST(amount_microusd AS TEXT) amount FROM usage_ledger WHERE resource='model' OR unit='generated_image' ORDER BY reservation_id,event_key").all()).results;
  assert.equal(paid.length,3);assert.ok(paid.some(row=>row.amount==='18000'));
  if(cutoff==='after_clear'){
    const response=structuredClone(run.response);response.status='completed';response.completed_at=Math.floor(run.ended_at_ms/1000);response.usage=structuredClone(run.total);
    response.events.push({type:'response.completed',sequence_number:Math.max(response.next_sequence,response.reserved_sequence_end),response:{...structuredClone(run.terminal),completed_at:response.completed_at}});response.next_sequence=response.events.at(-1).sequence_number+1;
    const state=structuredClone(captured.data);state.run=null;state.response_head=response.id;state.record.status='idle';
    assert.equal((await stub.fetch('https://session/__canonical_clear',{method:'POST',body:JSON.stringify({state,response})})).status,204);
    await db.prepare('UPDATE usage_reservations SET execution_finished_at=? WHERE id=? AND account_id=?').bind(run.ended_at_ms,run.id,'migration-owner').run();
    captured.retained=response;
  }
  const options={...common,bindings:{...common.bindings,IMAGE_HANDOFF_TEST_FAULT:'after_transfer'},modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)};
  await mf.setOptions(convertV4MiniflareOptions(options));db=await mf.getD1Database('DB');
  const restored=await request('GET',`/v1/responses/${accepted.id}`);
  const expected=structuredClone(run.terminal);expected.completed_at=Math.floor(run.ended_at_ms/1000);expected.output.find(item=>item.type==='image_generation_call').result=hostedImagePng;
  assert.deepEqual(restored,expected);
  assert.equal((await request('GET',`/v1/sessions/${session.id}`)).run_id,null);
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(cleanupId).first('state'),'reserved','Interrupted handoff retains the original resource reservation');
  await mf.setOptions(convertV4MiniflareOptions({...options,bindings:{...options.bindings,IMAGE_HANDOFF_TEST_FAULT:'',BUILD_ID:'image-handoff-recovery'}}));db=await mf.getD1Database('DB');
  assert.deepEqual(await request('GET',`/v1/responses/${accepted.id}`),restored);
  assert.equal(imageCalls,1);assert.equal(calls.length,2);
  assert.equal(await db.prepare("SELECT COUNT(*) n FROM workspace_blob_refs WHERE kind='image-execution' AND response_id=?").bind(run.id).first('n'),0);
  const holders=(await db.prepare("SELECT ref_id,object_key FROM workspace_blob_refs WHERE kind='response-artifact' AND response_id=?").bind(run.id).all()).results;
  assert.deepEqual(holders,[{ref_id:'image:'+hash(JSON.stringify([run.id,operation.assets[0].artifact_id])),object_key:operation.assets[0].blob.object_key}]);
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(cleanupId).first('state'),'settled');
  assert.deepEqual((await db.prepare("SELECT reservation_id,event_key,CAST(amount_microusd AS TEXT) amount FROM usage_ledger WHERE resource='model' OR unit='generated_image' ORDER BY reservation_id,event_key").all()).results,paid);
  const eventsReply=await mf.dispatchFetch(`${origin}/v1/responses/${accepted.id}?stream=true&include_obfuscation=false`,{headers:{Authorization:`Bearer ${key}`}});
  const events=(await eventsReply.text()).split('\n\n').flatMap(block=>block.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))));
  assert.equal(events.at(-1).type,'response.completed');
  const knownPrefix=run.response.events.map(event=>structuredClone(event));
  for(const event of knownPrefix){delete event.obfuscation;if(event.type==='response.output_item.done'&&event.item.type==='image_generation_call')event.item.result=hostedImagePng;}
  assert.deepEqual(events.slice(0,knownPrefix.length),knownPrefix);
  const nativeNs=await mf.getDurableObjectNamespace('SESSIONS');
  const inspection=await(await nativeNs.get(nativeNs.idFromName('migration-owner:'+session.id)).fetch('https://session/__inspect?response='+run.id+'&execution='+encodeURIComponent(execution))).json();
  assert.equal(inspection.after_clear,true);
  assert.equal(inspection.state.run,null,'RunState clear commits before holder handoff');
  assert.equal(inspection.state.image_handoffs.length,0);
  assert.deepEqual(inspection.original,captured.retained,'Original canonical response is never rewritten by migration');
  assert.deepEqual(inspection.manifest,captured.manifest,'Original paid manifest remains immutable');
  if(cutoff==='before_clear')assert.deepEqual(inspection.adoption.original_run,run,'Original owned response bytes and lifecycle remain retained verbatim');
  else assert.equal(inspection.adoption,undefined,'An original already-cleared canonical Response needs no fabricated terminal adoption');
  assert.equal(inspection.handoff.finished,true);
  assert.equal(inspection.handoff.operations[0].transferred,true);
  const frames=(await db.prepare('SELECT descriptor_json,deleted FROM provider_response_frames WHERE account_id=? AND operation_id=?').bind(operation.plan.owner,execution).all()).results;
  assert.ok(frames.length>0);assert.ok(frames.every(frame=>frame.deleted===1));
  const cleanupCharges=(await db.prepare('SELECT event_key,CAST(quantity AS TEXT) quantity,CAST(amount_microusd AS TEXT) amount FROM usage_ledger WHERE reservation_id=? ORDER BY event_key').bind(cleanupId).all()).results;
  assert.ok(cleanupCharges.length>0);
  await mf.setOptions(convertV4MiniflareOptions({...options,bindings:{...options.bindings,IMAGE_HANDOFF_TEST_FAULT:'',BUILD_ID:'image-second-cold'}}));db=await mf.getD1Database('DB');
  assert.deepEqual(await request('GET',`/v1/responses/${accepted.id}`),restored);
  assert.equal((await request('GET',`/v1/sessions/${session.id}`)).run_id,null);
  assert.equal(calls.length,2);assert.equal(imageCalls,1);
  assert.deepEqual((await db.prepare('SELECT event_key,CAST(quantity AS TEXT) quantity,CAST(amount_microusd AS TEXT) amount FROM usage_ledger WHERE reservation_id=? ORDER BY event_key').bind(cleanupId).all()).results,cleanupCharges);
});
