import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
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

test('actual Rust historical branch and pending client result retain immutable journal boundaries after TypeScript replacement', {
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
      assert.ok(calls.length <= 4, 'A language cutover or original-key replay must never buy another model action');
      const content = ['','First retained answer.','', 'Client result accepted.', 'Historical fork accepted.'][calls.length];
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta: calls.length === 2 ? {role:'assistant',tool_calls:[{index:0,id:'call_retained',type:'function',function:{name:'client_lookup',arguments:'{\"query\":\"immutable\"}'}}]} : { role: 'assistant', content }, finish_reason: calls.length === 2 ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  const rustModules = [
    { type: 'ESModule', path: rustEntry }, { type: 'ESModule', path: path.join(rustBuild, 'index.js') },
    { type: 'CompiledWasm', path: path.join(rustBuild, 'index_bg.wasm') },
  ];
  const mf = new Miniflare(convertV4MiniflareOptions({ ...common, modulesRoot: rustBuild, modules: rustModules }));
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
  const agent = await request('POST', '/v1/agents', { name: 'Historical migration', instructions: 'Pinned historical policy.', model, tools: [], workspace: false }, 201);
  const session = await request('POST', `/v1/agents/${agent.id}/sessions`, {}, 201);
  const headers = {'X-Agents-Session':session.id};
  const original = await request('POST','/v1/responses',{model:agent.id,input:[{role:'developer',content:'PERSISTENT_DEVELOPER_POLICY'},{role:'user',content:'FIRST_BOUNDARY'}],metadata:{retained:'original metadata'},temperature:0.25},200,headers);
  const tools = [{type:'function',name:'client_lookup',parameters:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false},strict:true}];
  const pending = await request('POST','/v1/responses',{model:agent.id,previous_response_id:original.id,input:'LATER_CLIENT_BOUNDARY',tools},200,headers);
  assert.equal(pending.status,'completed');
  assert.equal(pending.output.find(item=>item.type==='function_call').call_id,'call_retained');
  assert.equal(calls.length,2);
  const beforeJournal = await request('GET',`/v1/sessions/${session.id}/messages?limit=100`);
  await mf.setOptions(convertV4MiniflareOptions({...common,modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  assert.deepEqual(await request('GET',`/v1/responses/${original.id}`),original,'GET retains the exact original public terminal object');
  assert.deepEqual(await request('GET',`/v1/responses/${pending.id}`),pending,'The original pending-tool terminal remains byte-semantically identical');
  const missing=await request('POST','/v1/responses',{model:agent.id,previous_response_id:pending.id,tools,input:'Missing the pending client result'},400);
  assert.equal(missing.error.code,'client_tool_outputs_required');
  assert.equal(calls.length,2,'Validation does not redispatch an original pending call');
  const continued = await request('POST','/v1/responses',{model:agent.id,previous_response_id:pending.id,tools,input:[{type:'function_call_output',call_id:'call_retained',output:'CLIENT_RESULT'}]});
  assert.equal(continued.output[0].content[0].text,'Client result accepted.');
  assert.ok(JSON.stringify(calls[2]).includes('LATER_CLIENT_BOUNDARY'));
  assert.ok(JSON.stringify(calls[2]).includes('CLIENT_RESULT'));
  assert.equal(calls[2].messages.filter(message=>message.role==='tool').length,1,'Pending original client call accepts one matching result');
  assert.equal(calls[2].messages[0].content,calls[1].messages[0].content,'Continuation preserves exact original historical system-prefix bytes');
  assert.equal(calls[2].messages.filter(message=>['system','developer'].includes(message.role)).length,1,'Historical instructions keep original role placement');
  await mf.setOptions(convertV4MiniflareOptions({...common,bindings:{...common.bindings,BUILD_ID:'cold-native-branch-check'},modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  const historical = await request('POST','/v1/responses',{model:agent.id,previous_response_id:original.id,input:'FORK_FROM_FIRST'});
  assert.equal(historical.output[0].content[0].text,'Historical fork accepted.');
  const historicalWire=JSON.stringify(calls[3]);
  assert.ok(historicalWire.includes('FIRST_BOUNDARY'));
  assert.ok(historicalWire.includes('First retained answer.'));
  assert.ok(historicalWire.includes('FORK_FROM_FIRST'));
  assert.ok(historicalWire.includes('PERSISTENT_DEVELOPER_POLICY'),'Historical user-supplied developer instructions retain their authority');
  assert.equal(calls[3].messages[0].content,calls[1].messages[0].content,'Historical fork preserves the original protected system-prefix bytes');
  assert.equal(calls[3].messages.filter(message=>['system','developer'].includes(message.role)).length,1);
  for(const later of ['LATER_CLIENT_BOUNDARY','CLIENT_RESULT','Client result accepted.','call_retained'])assert.ok(!historicalWire.includes(later),`Later journal authority leaked into historical fork: ${later}`);
  assert.equal(calls.length,4);
  const rows=await (await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first();
  assert.equal(rows.n,4,'Exactly the four original/admitted model calls settle');
  assert.ok(beforeJournal.data.length>0);
});
