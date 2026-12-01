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
import { nativeWorkerModules } from './bundle.mjs';
import { createIdentityFixture } from '../worker/auth-journey.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? '.temp/worker-rust-reference');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const nativeEntry = path.resolve(root, process.env.TYPESCRIPT_WORKER_BUNDLE ?? '.temp/worker-typescript/bundle/index.js');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'openrouter', model: 'test-model', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

test('actual Rust pre-commit caller terminal resumes its original durable result handoff after TypeScript replacement', {
  timeout: 90000,
  skip: artifactAvailable ? false : 'Set RUST_WORKER_BUILD_DIR to a compiled legacy Worker artifact to exercise the language migration',
}, async t => {
  await readFile(nativeEntry);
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
      assert.ok(calls.length <= 2, 'A language cutover or original-key replay must never buy another model action');
      const content = calls.length===1 ? '' : 'Original caller result accepted after cold migration.';
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta: calls.length === 1 ? {role:'assistant',tool_calls:[{index:0,id:'call_retained',type:'function',function:{name:'client_lookup',arguments:'{\"query\":\"immutable\"}'}}]} : { role: 'assistant', content }, finish_reason: calls.length === 1 ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  const wrapped=path.join(directory,'rust-wrapped.mjs'),originalJs=path.join(directory,'rust-original.mjs');
  await writeFile(originalJs,await readFile(path.join(rustBuild,'index.js')));
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as OriginalSession}from'./rust-original.mjs';import{readChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./rust-original.mjs';export class Session{constructor(state,env){this.storage=state.storage;this.armed=false;this.stopped=false;const storage=new Proxy(state.storage,{get:(target,key)=>{if(key==='put')return async(...args)=>{const result=await target.put(...args);if(args[0]==='session.v1'&&this.armed&&!this.stopped){const data=await readChunkJson(target,'session.v1');if(data.run?.terminal&&data.run?.ended_at_ms!=null){this.stopped=true;await target.put('fixture:captured-terminal',data.run.id);await new Promise(()=>{});}}return result};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});const facade=new Proxy(state,{get(target,key){if(key==='storage')return storage;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});this.original=new OriginalSession(facade,env);}fetch(req){const path=new URL(req.url).pathname;if(path==='/__arm'){this.armed=true;return new Response(null,{status:204})}if(path==='/__snapshot')return this.snapshot();return this.original.fetch(req)}alarm(){return this.original.alarm()}async snapshot(){const data=await readChunkJson(this.storage,'session.v1');return Response.json({captured:await this.storage.get('fixture:captured-terminal'),data,journal:await Promise.all(Array.from({length:data.journal_count??0},(_,index)=>readChunkJson(this.storage,'journal:'+index))),retained:await readChunkJson(this.storage,'response:'+data.run?.response?.id)})}}export default worker;`},outfile:wrapped,bundle:true,format:'esm',platform:'browser',external:['./rust-original.mjs'],logLevel:'silent'});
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
  const agent=await request('POST','/v1/agents',{name:'Caller terminal migration',instructions:'Pinned caller policy.',model,tools:[],workspace:false},201);
  const session=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const namespace=await mf.getDurableObjectNamespace('SESSIONS'),stub=namespace.get(namespace.idFromName('migration-owner:'+session.id));
  assert.equal((await stub.fetch('https://session/__arm')).status,204);
  const tools=[{type:'function',name:'client_lookup',parameters:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false},strict:true}];
  const accepted=await request('POST','/v1/responses',{model:agent.id,input:'Produce the durable caller handoff',tools,background:true},200,{'X-Agents-Session':session.id});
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
  assert.equal(calls.length,1);
  await writeFile(path.join(directory,'captured-rust-terminal.json'),JSON.stringify(captured,null,2));
  await mf.setOptions(convertV4MiniflareOptions({...common,modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  db=await mf.getD1Database('DB');
  const restored=await request('GET',`/v1/responses/${accepted.id}`);
  const expected={...captured.data.run.terminal,completed_at:Math.floor(captured.data.run.ended_at_ms/1000)};
  assert.deepEqual(restored,expected,'Original paid terminal object and caller item identity survive pre-commit recovery');
  assert.equal(calls.length,1);
  const sessionStatus=await request('GET',`/v1/sessions/${session.id}`);
  assert.equal(Object.hasOwn(sessionStatus,'pending_local_calls'),false,'The original full status contract has no pending_local_calls field');
  const sessionView=await request('GET',`/v1/sessions/${session.id}/view`);
  const pending=captured.data.messages.findLast(message=>message.role==='assistant').tool_calls;
  assert.deepEqual(sessionView.pending_local_calls,pending.map(call=>({call_id:call.id,name:call.function.name,arguments:call.function.arguments})),'The lightweight view retains the original normalized caller-call projection');
  const eventsResponse=await mf.dispatchFetch(`${origin}/v1/responses/${accepted.id}?stream=true`,{headers:{Authorization:`Bearer ${key}`}});
  assert.equal(eventsResponse.status,200);const wire=await eventsResponse.text();
  const events=wire.split(/\r?\n\r?\n/).flatMap(frame=>{const data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');return data&&data!=='[DONE]'?[JSON.parse(data)]:[]});
  assert.deepEqual(events.filter(event=>event.type!=='response.completed').map(({obfuscation,...event})=>event),captured.data.run.response.events.map(({obfuscation,...event})=>event));
  const result={model:agent.id,previous_response_id:accepted.id,tools,input:[{type:'function_call_output',call_id:'call_retained',output:'ORIGINAL_CLIENT_RESULT'}]};
  const invalid=await request('POST','/v1/responses',{...result,input:[{type:'function_call_output',call_id:'not-original',output:'wrong caller result'}]},400);
  assert.equal(invalid.error.code,'unexpected_tool_output');assert.equal(calls.length,1,'A wrong caller ID cannot dispatch inference');
  const successor=await request('POST','/v1/responses',result,200,{'Idempotency-Key':'original-caller-successor'});
  assert.equal(successor.status,'completed');assert.equal(calls.length,2);
  assert.equal(calls[1].messages.filter(message=>message.role==='tool'&&message.tool_call_id==='call_retained'&&message.content==='ORIGINAL_CLIENT_RESULT').length,1);
  await mf.setOptions(convertV4MiniflareOptions({...common,bindings:{...common.bindings,BUILD_ID:'second-caller-cold'},modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  assert.deepEqual(await request('GET',`/v1/responses/${accepted.id}`),restored);
  assert.deepEqual(await request('POST','/v1/responses',result,200,{'Idempotency-Key':'original-caller-successor'}),successor);
  assert.equal(calls.length,2);
});
