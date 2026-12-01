import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets, nativeWorkerModules } from './bundle.mjs';
import { build } from 'esbuild';
import { createNativeSemanticsProvider } from '../worker/native-semantics-journey.mjs';
import { createIdentityFixture } from '../worker/auth-journey.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? '.temp/worker-rust-reference');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const nativeEntry = path.resolve(root, process.env.TYPESCRIPT_WORKER_BUNDLE ?? '.temp/worker-typescript/bundle/index.js');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'openrouter', protocol:'responses', model: 'test-model', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

test('archived programmatic handoff continues after cold heap loss with canonical expired output', {timeout:90000,skip:artifactAvailable?false:'Set RUST_WORKER_BUILD_DIR to exact archived Worker'},async t=>{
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
  const calls = [];
  const nativeProvider=createNativeSemanticsProvider();
  const nativeRoute=nativeProvider.register('program-cold',[{output:[{type:'function_call',id:'vendor-program',call_id:'provider-program-call',name:'__agents_program',arguments:JSON.stringify({code:'const x=await tools.client({}); text(JSON.stringify(x));'}),status:'completed'}],usage:{input_tokens:100,output_tokens:10,total_tokens:110,input_tokens_details:{cached_tokens:20,cache_write_tokens:0},output_tokens_details:{reasoning_tokens:0},cost:0.00001}},{output:[{type:'message',id:'vendor-final',role:'assistant',status:'completed',content:[{type:'output_text',text:'Model observed lost source',annotations:[],logprobs:[]}]}],usage:{input_tokens:100,output_tokens:10,total_tokens:110,input_tokens_details:{cached_tokens:20,cache_write_tokens:0},output_tokens_details:{reasoning_tokens:0},cost:0.00001}}],{baseUrl:'https://openrouter.ai/api/v1',model:model.model});
  const tariffs=JSON.parse(deployment.env.staging.vars.RESOURCE_PRICING_JSON);
  for(const [unit,numerator,denominator]of[['dynamic_worker_creation_day',2000,1],['dynamic_worker_request',3,10],['dynamic_worker_cpu_slot_100ms',2,1]])tariffs.tariffs.push({resource:'worker',unit,microusd_numerator:numerator,quantity_denominator:denominator,price_version:tariffs.version});
  const common = {
    name: 'programmatic-cold-migration-worker',workerLoaders:{PROGRAM_LOADER:{}},
    compatibilityDate: '2026-10-23', compatibilityFlags: ['enable_request_signal'],
    resourcePersistencePath: path.join(directory, 'storage'),
    d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
    durableObjects: Object.fromEntries([
      ['SESSIONS', 'Session'], ['SESSION_4G', 'Session4G'], ['AUTH_SESSIONS', 'AuthSession'],
      ['CONVERSATION_STATE', 'ConversationState'], ['MODEL_OPERATIONS', 'ModelOperation'], ['FILE_INGEST', 'FileIngest'],
    ].map(([name, className]) => [name, { className, useSQLite: true }])),
    ratelimits: Object.fromEntries(['INGRESS', 'ACCOUNT', 'MUTATION'].map((name, index) => [`${name}_RATE_LIMITER`, { namespace_id: `${index + 1}`, simple: { limit: 1000, period: 60 } }])),
    bindings: {
      ENVIRONMENT: 'test', APP_ORIGIN: origin, ALLOWED_ORIGIN: origin, DATA_ENCRYPTION_KEY: encryptionKey,
      IDENTITY_ISSUER: 'https://identity.test', IDENTITY_WEB_CLIENT_ID: 'test-dashboard', IDENTITY_NATIVE_CLIENT_ID: 'test-native',
      IDENTITY_REDIRECT_URI: `${origin}/auth/callback`, IDENTITY_NATIVE_REDIRECT_URI: 'http://127.0.0.1/callback',
      IDENTITY_CLIENT_PRIVATE_JWK: JSON.stringify(identity.privateJwk), BILLING_PRODUCT_ID: 'agents', BILLING_MODE: 'test',
      DEFAULT_PROVIDER: model.provider, DEFAULT_MODEL: model.model, MODEL_REGISTRY_JSON: JSON.stringify([model]),
      RESOURCE_PRICING_JSON: JSON.stringify(tariffs),HOSTED_TOOL_RUNTIMES:'programmatic_tool_calling',
      MODEL_PRICING_JSON: JSON.stringify({ 'openrouter/test-model': { input_microusd_per_million: 300000, cached_input_microusd_per_million: 6000, output_microusd_per_million: 1200000, revision: 'language-migration' } }),
      OPENROUTER_API_KEY: nativeRoute.key, RUN_RESOURCE_RESERVATION_MICROUSD: '20000', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000',
    },
    outboundService: async request => {
      if (request.url === 'https://identity.test/token' || request.url === 'https://identity.test/revoke') return identity.handle(request);
      if (request.url === 'https://identity.test/jwks') return Response.json(identity.jwks);
      if (request.url === 'https://identity.test/.well-known/openid-configuration') return Response.json({
        issuer: 'https://identity.test', authorization_endpoint: 'https://identity.test/authorize', token_endpoint: 'https://identity.test/token',
        jwks_uri: 'https://identity.test/jwks', revocation_endpoint: 'https://identity.test/revoke', end_session_endpoint: 'https://identity.test/logout',
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      });
      assert.equal(request.url,'https://openrouter.ai/api/v1/responses');
      calls.push(await request.clone().json());assert.ok(calls.length<=2);return nativeProvider.handle(request);
    },
  };
  const rustModules = [
    { type: 'ESModule', path: rustEntry }, { type: 'ESModule', path: path.join(rustBuild, 'index.js') },
    { type: 'CompiledWasm', path: path.join(rustBuild, 'index_bg.wasm') },
  ];
  let mf = new Miniflare(convertV4MiniflareOptions({ ...common, modulesRoot: rustBuild, modules: rustModules }));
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
  const tools=[{type:'programmatic_tool_calling'},{type:'function',name:'client',allowed_callers:['programmatic'],strict:true,parameters:{type:'object',properties:{},additionalProperties:false},output_schema:{type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false}}];
  const agent=await request('POST','/v1/agents',{name:'Cold program',instructions:'Pinned cold policy',model,tools:[],workspace:false},201);
  const first=await request('POST','/v1/responses',{model:agent.id,tools,input:'Run caller program'});
  assert.equal(first.status,'completed',JSON.stringify(first));
  const program=first.output.find(item=>item.type==='program'),call=first.output.find(item=>item.type==='function_call');
  assert.ok(program&&call,JSON.stringify(first));assert.equal(calls.length,1);
  await writeFile(path.join(directory,'parent.json'),JSON.stringify(first,null,2));
  await mf.dispose();
  const target=process.env.LEGACY_PROGRAM_TARGET??'typescript';
  let targetOptions;
  if(target==='rust'){targetOptions=convertV4MiniflareOptions({...common,modulesRoot:rustBuild,modules:rustModules});mf=new Miniflare(targetOptions);}
  else{
    const fixture=staticWorkerAssets({data:true}),entry=path.join(directory,'native.mjs');
    await build({stdin:{resolveDir:root,contents:`import worker,{Session as NativeSession}from'./apps/worker/src/index.ts';import{readChunkJson}from'./apps/worker/src/persistence.ts';import{supportsLegacyProgrammaticSuccessor}from'./apps/worker/src/legacy-programmatic-successor.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends NativeSession{constructor(state,env){let armed=false;const storage=new Proxy(state.storage,{get(target,key){if(key==='transaction')return async callback=>{const result=await target.transaction(callback);if(armed){armed=false;throw Error('Injected interruption after durable Program acceptance')}return result};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});const facade=new Proxy(state,{get(target,key){if(key==='storage')return storage;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});super(facade,env);this.store=state.storage;this.arm=()=>{armed=true}}async fetch(req){if(new URL(req.url).pathname==='/__arm'){this.arm();return new Response(null,{status:204})}if(new URL(req.url).pathname==='/__snapshot'){const data=await readChunkJson(this.store,'session.v1');return Response.json({data,journal:await Promise.all(Array.from({length:data.journal_count??0},(_,index)=>readChunkJson(this.store,'journal:'+index))),supported:supportsLegacyProgrammaticSuccessor(data,data.run?.response)})}if(new URL(req.url).pathname==='/__program')return Response.json({program:await readChunkJson(this.store,new URL(req.url).searchParams.get('key')+':state'),receipt:await readChunkJson(this.store,new URL(req.url).searchParams.get('key'))});if(new URL(req.url).pathname==='/__alarm'){await super.alarm();return new Response(null,{status:204})}return super.fetch(req)}}export default worker;`},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[fixture.plugin]});
    targetOptions=convertV4MiniflareOptions({...common,modulesRoot:directory,modules:[{type:'ESModule',path:entry},...await fixture.modules(directory)]});mf=new Miniflare(targetOptions);
  }
  db=await mf.getD1Database('DB');
  let originalSnapshot;
  if(target!=='rust'){const route=await db.prepare('SELECT session_id FROM response_routes WHERE id=?').bind(first.id).first();const ns=await mf.getDurableObjectNamespace('SESSIONS'),snapshot=await(await ns.get(ns.idFromName('migration-owner:'+route.session_id)).fetch('https://session/__snapshot')).json();await writeFile(path.join(directory,'snapshot.json'),JSON.stringify(snapshot,null,2));originalSnapshot=snapshot;assert.equal(snapshot.supported,true);}
  const input={type:'function_call_output',call_id:call.call_id,caller:call.caller,output:'{"value":7}'};
  const successorBody={model:agent.id,previous_response_id:first.id,tools,input:[input],...(process.env.LEGACY_PROGRAM_BACKGROUND==='1'?{background:true}:{})};
  if(target!=='rust'){const forged=await request('POST','/v1/responses',{model:agent.id,previous_response_id:first.id,tools,input:[{...input,caller:{type:'program',caller_id:'forged'}}]},400);assert.equal(forged.error.code,'invalid_programmatic_output');const invalid=await request('POST','/v1/responses',{model:agent.id,previous_response_id:first.id,tools,input:[{...input,output:'{"value":"wrong-type"}'}]},400);assert.equal(invalid.error.code,'invalid_programmatic_output');assert.equal(calls.length,1);}
  if(target!=='rust'&&process.env.LEGACY_PROGRAM_ACCEPTANCE_CRASH==='1'){const ns=await mf.getDurableObjectNamespace('SESSIONS'),stub=ns.get(ns.idFromName('migration-owner:'+originalSnapshot.data.record.id));assert.equal((await stub.fetch('https://session/__arm')).status,204);await request('POST','/v1/responses',successorBody,500,{'Idempotency-Key':'legacy-cold-successor'});assert.equal(calls.length,1,'Durable acceptance cannot issue the next model before its public Session snapshot is committed');await mf.dispose();mf=new Miniflare(targetOptions);db=await mf.getD1Database('DB');}
  let successor=await request('POST','/v1/responses',successorBody,200,{'Idempotency-Key':'legacy-cold-successor'});
  for(let attempt=0;attempt<100&&['queued','in_progress'].includes(successor.status);attempt++){await new Promise(resolve=>setTimeout(resolve,20));successor=await request('GET',`/v1/responses/${successor.id}`);}
  await writeFile(path.join(directory,'successor.json'),JSON.stringify(successor,null,2));
  await writeFile(path.join(directory,'provider-inputs.json'),JSON.stringify(calls,null,2));
  const wireReply=await mf.dispatchFetch(`${origin}/v1/responses/${successor.id}?stream=true&include_obfuscation=false`,{headers:{Authorization:`Bearer ${key}`}});assert.equal(wireReply.status,200);const wire=await wireReply.text();const events=wire.split('\n\n').flatMap(frame=>{const data=frame.split('\n').find(line=>line.startsWith('data:'));return data?[JSON.parse(data.slice(5))]:[]});for(const event of events.filter(event=>['response.created','response.in_progress'].includes(event.type)))assert.deepEqual(event.response.output,[],'Initial immutable events precede publication of the program result');
  assert.equal(successor.status,'completed',JSON.stringify(successor));
  const output=successor.output.find(item=>item.type==='program_output');assert.ok(output,JSON.stringify(successor));
  assert.equal(output.status,'incomplete');assert.deepEqual(JSON.parse(output.result),{error:{code:'program_runtime_expired'}});assert.equal(output.call_id,program.call_id);
  assert.equal(calls.length,2);
  const internalResult=JSON.stringify({billing_pending:false,program_call_id:program.call_id,result:JSON.stringify({error:{code:'program_runtime_expired'}}),status:'incomplete'});
  assert.deepEqual(calls[1].input,[...calls[0].input,{type:'function_call',id:'vendor-program',call_id:'provider-program-call',name:'__agents_program',arguments:JSON.stringify({code:'const x=await tools.client({}); text(JSON.stringify(x));'}),status:'completed'},{type:'function_call_output',call_id:'provider-program-call',output:[{type:'input_text',text:internalResult}]}],'The cold successor uses the exact archived raw program call and array-shaped tool result, not a replayed source');
  assert.deepEqual(await request('GET',`/v1/responses/${first.id}`),first);
  const replay=await request('POST','/v1/responses',successorBody,200,{'Idempotency-Key':'legacy-cold-successor'});assert.deepEqual(replay,successor);assert.equal(calls.length,2);
  const runs=await db.prepare("SELECT id,state FROM usage_reservations WHERE account_id='migration-owner' AND idempotency_key LIKE 'run:%'").all();
  assert.equal(runs.results.length,1);assert.equal(runs.results[0].id,first.id);
  const ledger=await db.prepare("SELECT event_key,amount_microusd FROM usage_ledger WHERE resource='model' ORDER BY event_key").all();
  assert.equal(ledger.results.length,2);assert.ok(ledger.results.some(row=>row.event_key===`response:${successor.id}:round:0`));
  if(target!=='rust'){const ns=await mf.getDurableObjectNamespace('SESSIONS'),stub=ns.get(ns.idFromName('migration-owner:'+originalSnapshot.data.record.id)),operation=originalSnapshot.data.run.response.programmatic.operation;const stored=await(await stub.fetch('https://session/__program?key='+encodeURIComponent(operation))).json();assert.deepEqual(stored.program.phase,{state:'incomplete',code:'program_runtime_expired'});assert.deepEqual(stored.program.calls[0].state.result,{value:7});const current=await(await stub.fetch('https://session/__snapshot')).json();assert.equal(current.data.run,null);if(successorBody.background)assert.equal(await db.prepare("SELECT CAST(quantity AS TEXT) AS quantity FROM resource_observations WHERE run_id=? AND event_key='worker.wall'").bind(first.id).first('quantity'),String(originalSnapshot.data.run.worker_duration_ms));assert.deepEqual(current.journal.slice(0,originalSnapshot.journal.length),originalSnapshot.journal);assert.equal(current.journal.length,originalSnapshot.journal.length+2,'Only the original program tool result and new final answer extend the accepted source');assert.equal(current.journal.filter(message=>message.role==='user'&&message.content==='Run caller program').length,1);assert.equal(current.journal.at(-2).tool_call_id,'provider-program-call');assert.equal(JSON.parse(current.journal.at(-2).content).status,'incomplete');assert.equal(current.journal.at(-1).content,'Model observed lost source');const pending=await db.prepare("SELECT event_key FROM resource_observations WHERE run_id=? AND status='pending'").bind(first.id).all();assert.ok(pending.results.length);await db.prepare("UPDATE resource_observations SET status='observed',quantity=0,observed_at=? WHERE run_id=? AND status='pending'").bind(Date.now(),first.id).run();assert.equal((await stub.fetch('https://session/__alarm')).status,204);assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(first.id).first('state'),'settled');assert.deepEqual(await request('GET',`/v1/responses/${successor.id}`),successor);await mf.dispose();mf=new Miniflare(targetOptions);db=await mf.getD1Database('DB');assert.deepEqual(await request('GET',`/v1/responses/${first.id}`),first);assert.deepEqual(await request('GET',`/v1/responses/${successor.id}`),successor);assert.deepEqual(await request('POST','/v1/responses',successorBody,200,{'Idempotency-Key':'legacy-cold-successor'}),successor);assert.equal(calls.length,2);}
  console.log(JSON.stringify({target,directory,first:first.id,successor:successor.id,runs:runs.results,ledger:ledger.results,provider_calls:calls.length}));
});
