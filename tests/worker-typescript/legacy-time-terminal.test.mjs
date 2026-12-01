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

const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? '.temp/worker-rust-reference');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const nativeEntry = path.resolve(root, '.temp/legacy-time-terminal-bundle/index.mjs');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'openrouter', model: 'test-model', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

test('actual Rust closed Time terminal preserves its paid result while an unknown dispatch remains fenced', {
  timeout: 90000,
  skip: artifactAvailable ? false : 'Set RUST_WORKER_BUILD_DIR to a compiled legacy Worker artifact to exercise the language migration',
}, async t => {
  await mkdir(path.dirname(nativeEntry),{recursive:true});
  const nativeAssets=staticWorkerAssets({data:true});
  await build({entryPoints:[path.join(root,'apps/worker/src/index.ts')],outfile:nativeEntry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[nativeAssets.plugin]});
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
  const calls = [];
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
      ENVIRONMENT: 'test', APP_ORIGIN: origin, ALLOWED_ORIGIN: origin, DATA_ENCRYPTION_KEY: encryptionKey,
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
      assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(request.headers.get('Authorization'), 'Bearer synthetic-migration-provider-key');
      const input = await request.json();
      calls.push(input);
      assert.equal(input.stream, true);
      assert.ok(calls.length <= 4, 'A language cutover or original-key replay must never buy another model action');
      const wantsTime=calls.length===1||JSON.stringify(input.messages).includes('UNKNOWN_TIME_DISPATCH');
      const content=wantsTime?'':calls.length===2?'The retained Time result has been consumed exactly once.':'Successor consumes the original closed Time history.';
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta: wantsTime ? {role:'assistant',tool_calls:[{index:0,id:'call_time',type:'function',function:{name:'time',arguments:'{}'}}]} : { role: 'assistant', content }, finish_reason: wantsTime ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  const wrapped=path.join(directory,'rust-wrapped.mjs'),originalJs=path.join(directory,'rust-original.mjs');
  await writeFile(originalJs,await readFile(path.join(rustBuild,'index.js')));
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as OriginalSession}from'./rust-original.mjs';import{readChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./rust-original.mjs';export class Session{constructor(state,env){this.storage=state.storage;this.armed=false;this.stopped=false;this.phase='closed';const storage=new Proxy(state.storage,{get:(target,key)=>{if(key==='put')return async(...args)=>{const result=await target.put(...args);if(args[0]==='session.v1'&&this.armed&&!this.stopped){const data=await readChunkJson(target,'session.v1');if(this.phase==='dispatch'?data.run?.tool_dispatches?.length&&!data.run?.terminal:data.run?.terminal&&data.run?.ended_at_ms!=null){this.stopped=true;await target.put('fixture:captured-terminal',data.run.id);await new Promise(()=>{});}}return result};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});const facade=new Proxy(state,{get(target,key){if(key==='storage')return storage;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});this.original=new OriginalSession(facade,env);}fetch(req){const path=new URL(req.url).pathname;if(path==='/__arm'){this.phase=new URL(req.url).searchParams.get('phase')??'closed';this.armed=true;return new Response(null,{status:204})}if(path==='/__snapshot')return this.snapshot();return this.original.fetch(req)}alarm(){return this.original.alarm()}async snapshot(){const data=await readChunkJson(this.storage,'session.v1');return Response.json({captured:await this.storage.get('fixture:captured-terminal'),data,journal:await Promise.all(Array.from({length:data.journal_count??0},(_,index)=>readChunkJson(this.storage,'journal:'+index))),retained:await readChunkJson(this.storage,'response:'+data.run?.response?.id)})}}export default worker;`},outfile:wrapped,bundle:true,format:'esm',platform:'browser',external:['./rust-original.mjs'],logLevel:'silent'});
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
  const agent=await request('POST','/v1/agents',{name:'Caller terminal migration',instructions:'Pinned Time policy.',model,tools:['time'],workspace:false},201);
  const session=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const namespace=await mf.getDurableObjectNamespace('SESSIONS'),stub=namespace.get(namespace.idFromName('migration-owner:'+session.id));
  assert.equal((await stub.fetch('https://session/__arm')).status,204);
  const tools=[];
  const accepted=await request('POST','/v1/responses',{model:agent.id,input:'Read the registered time tool, then answer.',tools,max_tool_calls:4,background:true},200,{'X-Agents-Session':session.id});
  let captured;
  for(let tries=0;tries<100;tries++){
    captured=await(await stub.fetch('https://session/__snapshot')).json();
    if(captured.captured)break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(captured.captured,'Exact archived Rust must durably reach terminal/end before the injected storage wait');
  assert.equal(captured.data.run.terminal.id,accepted.id);
  assert.equal(captured.data.run.pending_completion,null);
  assert.equal(captured.data.run.response.awaiting_calls.length,0,'The original pre-commit terminal has not yet copied pending calls into its public Response state');
  assert.equal(captured.data.run.response.branch_point.pending_calls.length,0);
  assert.equal(calls.length,2,'Time is already consumed by exactly two original model rounds');
  const run=captured.data.run;
  const expectedKey=`${Buffer.byteLength(run.id)}:${run.id}:1:${Buffer.byteLength('call_time')}:call_time`;
  assert.deepEqual(run.tool_dispatches,[expectedKey]);
  const originalTime=captured.journal.find(message=>message.role==='tool'&&message.tool_call_id==='call_time');
  assert.ok(originalTime);const payload=JSON.parse(originalTime.content);assert.equal(typeof payload.utc,'string');assert.equal(typeof payload.unix_ms,'number');
  assert.equal(calls[1].messages.filter(message=>message.role==='tool'&&message.tool_call_id==='call_time'&&message.content===originalTime.content).length,1);
  const paid=(await db.prepare("SELECT reservation_id,event_key,CAST(amount_microusd AS TEXT) AS amount FROM usage_ledger WHERE resource='model' ORDER BY event_key,reservation_id").all()).results;
  assert.deepEqual(paid.map(({event_key,amount})=>({event_key,amount})),[{event_key:'round:0',amount:'10'},{event_key:'round:1',amount:'10'}]);
  const entitlementNow=Math.floor(Date.now()/1000),subscriptions=[{id:'time-cutoff-go',product_id:'agents',plan_id:'agents-go',status:'active',current_period_start:entitlementNow-10,current_period_end:entitlementNow+3600,entitlements:['agents.access','agents.tier.go']}];
  await db.prepare("INSERT INTO subscription_snapshots(account_id,product_id,subscription_json,fetched_at,valid_until) VALUES('migration-owner','agents',?,?,?) ON CONFLICT(account_id,product_id) DO UPDATE SET subscription_json=excluded.subscription_json,fetched_at=excluded.fetched_at,valid_until=excluded.valid_until").bind(JSON.stringify(subscriptions),entitlementNow,entitlementNow+300).run();
  const unknownSession=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const unknownStub=namespace.get(namespace.idFromName('migration-owner:'+unknownSession.id));
  assert.equal((await unknownStub.fetch('https://session/__arm?phase=dispatch')).status,204);
  const unknownAccepted=await request('POST','/v1/responses',{model:agent.id,input:'UNKNOWN_TIME_DISPATCH',max_tool_calls:4,background:true},200,{'X-Agents-Session':unknownSession.id});
  let unknown;
  for(let tries=0;tries<100;tries++){
    unknown=await(await unknownStub.fetch('https://session/__snapshot')).json();
    if(unknown.captured)break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(unknown.captured);assert.equal(unknown.data.run.terminal,null);assert.equal(unknown.data.run.tool_dispatches.length,1);
  assert.ok(!unknown.journal.some(message=>message.role==='tool'),'Unknown original dispatch has no retained Time result');
  assert.equal(calls.length,3);
  await writeFile(path.join(directory,'captured-rust-terminal.json'),JSON.stringify({closed:captured,unknown},null,2));
  const options={...common,modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)};
  await mf.setOptions(convertV4MiniflareOptions(options));db=await mf.getD1Database('DB');
  const restored=await request('GET',`/v1/responses/${accepted.id}`);
  const expected={...run.terminal,completed_at:Math.floor(run.ended_at_ms/1000)};
  assert.deepEqual(restored,expected);
  assert.equal((await request('GET',`/v1/sessions/${session.id}`)).run_id,null);
  assert.equal((await request('GET',`/v1/responses/${unknownAccepted.id}`)).status,'in_progress');
  assert.equal((await request('GET',`/v1/sessions/${unknownSession.id}`)).run_id,unknown.data.run.id,'A budget key without a result does not authorize terminal adoption');
  assert.equal(calls.length,3);
  const migratedCharges=(await db.prepare("SELECT reservation_id,event_key,CAST(amount_microusd AS TEXT) AS amount FROM usage_ledger WHERE resource='model' ORDER BY event_key,reservation_id").all()).results;
  assert.equal(migratedCharges.length,3);assert.deepEqual(migratedCharges.filter(row=>paid.some(prior=>prior.reservation_id===row.reservation_id)),paid,'Migration preserves both exact original model receipts and prices');
  const eventsResponse=await mf.dispatchFetch(`${origin}/v1/responses/${accepted.id}?stream=true`,{headers:{Authorization:`Bearer ${key}`}});
  assert.equal(eventsResponse.status,200);const wire=await eventsResponse.text();
  const events=wire.split(/\r?\n\r?\n/).flatMap(frame=>{const data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');return data&&data!=='[DONE]'?[JSON.parse(data)]:[]});
  assert.deepEqual(events.filter(event=>event.type!=='response.completed').map(({obfuscation,...event})=>event),run.response.events.map(({obfuscation,...event})=>event));
  assert.equal(events.at(-1).type,'response.completed');
  const successorRequest={model:agent.id,previous_response_id:accepted.id,input:'Continue from the exact retained Time result.'};
  const successor=await request('POST','/v1/responses',successorRequest,200,{'Idempotency-Key':'original-time-successor'});
  assert.equal(successor.status,'completed');assert.equal(calls.length,4);
  assert.equal(calls[3].messages.filter(message=>message.role==='tool'&&message.tool_call_id==='call_time'&&message.content===originalTime.content).length,1);
  assert.equal(calls[3].messages[0].content,calls[1].messages[0].content,'Historical fixed prefix remains exactly where the original Rust provider saw it');
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n'),4);
  await mf.setOptions(convertV4MiniflareOptions({...options,bindings:{...options.bindings,BUILD_ID:'time-second-cold'}}));
  assert.deepEqual(await request('GET',`/v1/responses/${accepted.id}`),restored);
  assert.deepEqual(await request('POST','/v1/responses',successorRequest,200,{'Idempotency-Key':'original-time-successor'}),successor);
  assert.equal((await request('GET',`/v1/sessions/${unknownSession.id}`)).run_id,unknown.data.run.id);
  assert.equal(calls.length,4);
  const coldDb=await mf.getD1Database('DB'),coldCharges=(await coldDb.prepare("SELECT reservation_id,event_key,CAST(amount_microusd AS TEXT) AS amount FROM usage_ledger WHERE resource='model' ORDER BY event_key,reservation_id").all()).results;
  assert.equal(coldCharges.length,4);assert.deepEqual(coldCharges.filter(row=>paid.some(prior=>prior.reservation_id===row.reservation_id)),paid);
});
