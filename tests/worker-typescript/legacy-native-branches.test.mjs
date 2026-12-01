import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { nativeWorkerModules } from './bundle.mjs';
import { createIdentityFixture } from '../worker/auth-journey.mjs';
import { createNativeSemanticsProvider } from '../worker/native-semantics-journey.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? '.temp/worker-rust-reference');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const nativeEntry = path.resolve(root, process.env.TYPESCRIPT_WORKER_BUNDLE ?? '.temp/worker-typescript/bundle/index.js');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'byok', credential_id:'cred_original_native', model: 'test-model', protocol:'responses', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

test('closed original native history continues through TypeScript with identical raw provider input', {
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
  const provider=createNativeSemanticsProvider();
  const privateReasoning={type:'reasoning',id:'vendor-original-reasoning',summary:[{type:'summary_text',text:'Public summary'}],encrypted_content:'ORIGINAL_PRIVATE_CIPHERTEXT',content:[{type:'reasoning_text',text:'ORIGINAL_PRIVATE_REASONING'}]};
  const message=text=>({type:'message',id:'vendor-'+text.replaceAll(' ','-'),role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[],logprobs:[]}]});
  const route=provider.register('legacy-branch',[{output:[privateReasoning,message('Original native answer')]},{output:[message('Original continuation')]},{output:[message('Native continuation')]}],{baseUrl:'https://openrouter.ai/api/v1',model:model.model});
  for (const action of route.actions) action.usage={input_tokens:100,output_tokens:10,total_tokens:110,cost:0.00001,input_tokens_details:{cached_tokens:20},output_tokens_details:{reasoning_tokens:0}};
  const calls=route.requests;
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
      OPENROUTER_API_KEY: route.key, RUN_RESOURCE_RESERVATION_MICROUSD: '20000', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000',
    },
    outboundService: async request => {
      if (request.url === 'https://identity.test/token' || request.url === 'https://identity.test/revoke') return identity.handle(request);
      if (request.url === 'https://identity.test/jwks') return Response.json(identity.jwks);
      if (request.url === 'https://identity.test/.well-known/openid-configuration') return Response.json({
        issuer: 'https://identity.test', authorization_endpoint: 'https://identity.test/authorize', token_endpoint: 'https://identity.test/token',
        jwks_uri: 'https://identity.test/jwks', revocation_endpoint: 'https://identity.test/revoke', end_session_endpoint: 'https://identity.test/logout',
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
      });
      const native=await provider.handle(request);
      assert.ok(native,request.url);
      return native;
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
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(encryptionKey,'base64url'),nonce);
  cipher.setAAD(Buffer.from('byok:migration-owner:cred_original_native'));
  const encrypted=Buffer.concat([Buffer.from([1]),nonce,cipher.update(route.key),cipher.final(),cipher.getAuthTag()]).toString('base64url');
  await db.prepare("INSERT INTO provider_keys(id,account_id,provider,protocol,base_url,name,key_encrypted,created_at,updated_at) VALUES('cred_original_native','migration-owner','cred_original_native','openai',?,'Original native fixture',?,0,0)").bind(route.baseUrl,encrypted).run();
  async function request(method, endpoint, body, expected = 200, extra = {}) {
    const response = await mf.dispatchFetch(`${origin}${endpoint}`, { method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const wire = await response.text();
    assert.equal(response.status, expected, `${method} ${endpoint}: ${wire}`);
    return wire ? JSON.parse(wire) : null;
  }
  const agent=await request('POST','/v1/agents',{name:'Native history migration',instructions:'Pinned native policy.',model,tools:[],workspace:false},201);
  const session=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const headers={'X-Agents-Session':session.id};
  const original=await request('POST','/v1/responses',{model:agent.id,input:'FIRST_NATIVE_INPUT'},200,headers);
  assert.equal(original.status,'completed');
  const logicalSecond={model:agent.id,previous_response_id:original.id,input:'IDENTICAL_SECOND_INPUT'};
  const oldContinuation=await request('POST','/v1/responses',logicalSecond,200,headers);
  assert.equal(oldContinuation.status,'completed');
  assert.equal(calls.length,2);
  await mf.setOptions(convertV4MiniflareOptions({...common,modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  assert.deepEqual(await request('GET',`/v1/responses/${original.id}`),original);
  db=await mf.getD1Database('DB');
  const foreign=await request('POST','/v1/agents',{name:'Different Agent',instructions:'Different authority',model,tools:[],workspace:false},201);
  const beforeForeign=await db.prepare('SELECT COUNT(*) AS n FROM sessions').first('n');
  const rejected=await request('POST','/v1/responses',{...logicalSecond,model:foreign.id},409);
  assert.equal(rejected.error.code,'legacy_branch_native_projection_pending');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sessions').first('n'),beforeForeign,'Cross-Agent rejection occurs before importing private raw into any child');
  await request('POST','/v1/responses/input_tokens',{model:foreign.id,previous_response_id:original.id,input:'Foreign counter must not receive private original history'},409);
  await request('POST','/v1/responses/compact',{model:foreign.id,previous_response_id:original.id,input:'Foreign compaction must not receive private original history'},409);
  assert.equal(route.countCalls,0);
  assert.equal(calls.length,2);
  assert.equal(calls.length,2);
  const continued=await request('POST','/v1/responses',logicalSecond);
  assert.equal(continued.status,'completed');
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].input,calls[1].input,'The same logical continuation preserves the exact original provider input including raw reasoning and context revision placement');
  assert.equal(calls[2].input.find(item=>item.type==='reasoning').encrypted_content,privateReasoning.encrypted_content);
  for(const value of [original,continued])for(const marker of ['ORIGINAL_PRIVATE_CIPHERTEXT','ORIGINAL_PRIVATE_REASONING'])assert.ok(!JSON.stringify(value).includes(marker),'Private provider history is not public output');
  const rows=await(await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first();
  assert.equal(rows.n,3);
  const child=await db.prepare('SELECT session_id FROM response_routes WHERE id=?').bind(continued.id).first('session_id');
  await db.prepare("UPDATE provider_keys SET base_url='https://changed-native.example.com/v1' WHERE id='cred_original_native'").run();
  await mf.setOptions(convertV4MiniflareOptions({...common,bindings:{...common.bindings,BUILD_ID:'cold-changed-route'},modulesRoot:path.dirname(nativeEntry),modules:await nativeWorkerModules(nativeEntry)}));
  const countBefore=route.countCalls;
  for(const [endpoint,body,extra] of [
    ['/v1/responses',{model:agent.id,previous_response_id:continued.id,input:'Must not leave original binding'},{}],
    ['/v1/responses',{model:agent.id,input:'Implicit Session history must retain original binding'},{'X-Agents-Session':child}],
    ['/v1/responses/input_tokens',{model:agent.id,previous_response_id:continued.id,input:'Count cannot expose private history to changed binding'},{}],
  ])await request('POST',endpoint,body,409,extra);
  assert.equal(calls.length,3,'Changed provider binding never receives retained private model history');
  assert.equal(route.countCalls,countBefore,'Changed provider binding never receives retained private counter history');
  assert.deepEqual(await request('GET',`/v1/responses/${original.id}`),original,'A changed binding does not strand retained public state');
});
