import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
import {build} from 'esbuild';
import { createIdentityFixture } from '../worker/auth-journey.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rustBuild = path.resolve(root, process.env.RUST_WORKER_BUILD_DIR ?? '.temp/worker-rust-reference');
const rustEntry = path.join(rustBuild, 'worker/shim.mjs');
const origin = 'https://agents.test';
const key = 'mag_migration_synthetic_local_credential';
const hash = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const model = { provider: 'openrouter', model: 'test-model', context_window: 10000, max_output_tokens: 1000 };
const artifactAvailable = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rustBuild, name)));

test('native management preserves original route admission and nullable Append semantics', { timeout: 90000 }, async t => {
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
  let pendingGate;
  function gate() {
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const completed = new Promise(resolve => { release = resolve; });
    return { started, completed, entered, release, used: false };
  }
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
      if (pendingGate && !pendingGate.used && JSON.stringify(input).includes('HELD_MANAGEMENT_INPUT')) {
        pendingGate.used = true; pendingGate.entered(); await pendingGate.completed;
      }
      assert.equal(input.stream, true);
      
      const content = ['','First retained answer.','', 'Client result accepted.', 'Historical fork accepted.'][calls.length];
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta:{ role: 'assistant', content:'Known management answer' }, finish_reason:'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  const rustModules = [
    { type: 'ESModule', path: rustEntry }, { type: 'ESModule', path: path.join(rustBuild, 'index.js') },
    { type: 'CompiledWasm', path: path.join(rustBuild, 'index_bg.wasm') },
  ];
  const assets = staticWorkerAssets({ data: true }), entry = path.join(directory, 'management-native.mjs');
  await build({ entryPoints: [path.join(root, 'apps/worker/src/index.ts')], outfile: entry, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  const nativeOptions = convertV4MiniflareOptions({ ...common, modulesRoot: directory, modules: [{ type: 'ESModule', path: entry }, ...await assets.modules(directory)] });
  const mf = new Miniflare(artifactAvailable ? convertV4MiniflareOptions({ ...common, modulesRoot: rustBuild, modules: rustModules }) : nativeOptions);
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

  const agent=await request('POST','/v1/agents',{name:'Management audit',instructions:'Keep original policy.',model,tools:[],workspace:false},201);
  const session=await request('POST',`/v1/agents/${agent.id}/sessions`,{},201);
  const cases=[
   ['missing-agent-invalid-object','PUT','/v1/agents/missing',[]],
   ['missing-agent-unknown-field','PATCH','/v1/agents/missing',{extra:true}],
   ['missing-agent-sessions-method','PATCH','/v1/agents/missing/sessions',{}],
   ['usage-extra','GET','/v1/usage/extra'],
   ['sessions-extra','GET',`/v1/sessions/${session.id}/view/extra`],
   ['append-null-content','POST',`/v1/sessions/${session.id}/messages`,{content:null,messages:[{role:'user',content:'Normal user input'}]}],
   ['append-empty-tool-fields','POST',`/v1/sessions/${session.id}/messages`,{messages:[{role:'user',content:'Ordinary user input',tool_calls:[],tool_call_id:null}]}],
   ['append-explicit-empty','POST',`/v1/sessions/${session.id}/messages`,{content:'Queued while idle',messages:[],stream:false}],
   ['chat-string-stream','POST','/v1/chat/completions',{model:agent.id,messages:[{role:'user',content:'Invalid stream type'}],stream:'false'}],
   ['chat-pinned-temperature','POST','/v1/chat/completions',{model:agent.id,messages:[{role:'user',content:'Pinned generation controls'}],temperature:'0.3'}],
   ['chat-missing-explicit-session','POST','/v1/chat/completions',{model:agent.id,messages:[{role:'user',content:'Never create the missing selected session'}]},{'X-Agents-Session':'missing-selected-session'}],
   ['append-string-stream','POST',`/v1/sessions/${session.id}/messages`,{messages:[{role:'user',content:'Must reject a string stream flag'}],stream:'false'}],
  ];
  const report={};
  async function collect(runtime){
   const rows=[];
   db = await mf.getD1Database('DB');
   for(const[label,method,endpoint,body,extra={}]of cases){
    const beforeCalls = calls.length;
    const beforeSessions = await db.prepare('SELECT COUNT(*) AS n FROM sessions').first('n');
    const response=await mf.dispatchFetch(origin+endpoint,{method,headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json',...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const text=await response.text();let result;try{result=JSON.parse(text)}catch{}
    if (label === 'append-explicit-empty' && response.ok) {
      assert.deepEqual(Object.keys(result).sort(), ['input_revision', 'queued'], `${runtime}: steering acceptance body`);
      assert.equal(result.queued, true);
      assert.ok(Number.isInteger(result.input_revision) && result.input_revision > 0);
      for (let attempt = 0; attempt < 100; attempt++) {
        const state = await request('GET', `/v1/sessions/${session.id}/view`);
        if (state.status === 'idle' && state.run_id === null) break;
        assert.ok(attempt < 99, 'Accepted steering must finish before the next validation probe');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    rows.push({label,status:response.status,code:result?.error?.code,message:result?.error?.message,provider_calls:calls.length-beforeCalls,session_delta:(await db.prepare('SELECT COUNT(*) AS n FROM sessions').first('n'))-beforeSessions,content_type:response.headers.get('content-type'),...(label==='sessions-extra'?{view_id:result?.id}:{})});
   }
   report[runtime]=rows;
  }
  async function activeSteering(runtime) {
    pendingGate = gate();
    const currentGate = pendingGate, callsBefore = calls.length;
    const ledgerBefore = await (await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n');
    const initial = `HELD_MANAGEMENT_INPUT_${runtime}`, steered = `ACCEPTED_DURING_PROVIDER_IO_${runtime}`;
    const running = mf.dispatchFetch(`${origin}/v1/sessions/${session.id}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: initial }], stream: false }),
    }).then(async response => ({ status: response.status, text: await response.text() }));
    const timeout = setTimeout(() => currentGate.entered(), 10000);
    try {
      await currentGate.started;
      assert.equal(currentGate.used, true, `${runtime}: provider request must be pending before steering`);
      const accepted = await request('POST', `/v1/sessions/${session.id}/steer`, { content: steered });
      assert.deepEqual(Object.keys(accepted).sort(), ['input_revision', 'queued']);
      assert.equal(accepted.queued, true);
      const during = await request('GET', `/v1/sessions/${session.id}/messages?limit=100`);
      assert.equal(during.data.filter(entry => entry.message.content === steered).length, 1,
        `${runtime}: accepted steering must already be durable while provider I/O is pending`);
    } finally { clearTimeout(timeout); currentGate.release(); }
    const result = await running;
    assert.equal(result.status, 200, result.text);
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await request('GET', `/v1/sessions/${session.id}/view`);
      if (state.status === 'idle' && state.run_id === null) break;
      assert.ok(attempt < 99, `${runtime}: active steering must finish`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const after = await request('GET', `/v1/sessions/${session.id}/messages?limit=100`);
    assert.equal(after.data.filter(entry => entry.message.content === initial).length, 1,
      `${runtime}: starting input stays exactly once in the source journal`);
    assert.equal(after.data.filter(entry => entry.message.content === steered).length, 1,
      `${runtime}: steering is not appended again during completion projection`);
    const settledCalls = calls.length;
    assert.equal(settledCalls - callsBefore, 2, `${runtime}: one held model round and one round accepting steering`);
    assert.equal(calls.at(-1).messages.filter(message => message.content === steered).length, 1, `${runtime}: the next model round receives the accepted input exactly once`);
    const ledgerAfter = await (await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n');
    assert.equal(ledgerAfter - ledgerBefore, 2, `${runtime}: exactly two model receipts are settled`);
    const options = runtime === 'rust' ? convertV4MiniflareOptions({ ...common, bindings: { ...common.bindings, BUILD_ID: 'cold-management-rust' }, modulesRoot: rustBuild, modules: rustModules })
      : convertV4MiniflareOptions({ ...common, bindings: { ...common.bindings, BUILD_ID: 'cold-management-native' }, modulesRoot: directory, modules: [{ type: 'ESModule', path: entry }, ...await assets.modules(directory)] });
    await mf.setOptions(options);
    const cold = await request('GET', `/v1/sessions/${session.id}/messages?limit=100`);
    assert.deepEqual(cold, after, `${runtime}: a cold Session replays the same accepted source journal`);
    assert.equal(calls.length, settledCalls, `${runtime}: cold journal observation cannot dispatch a model`);
    report[`${runtime}_active_steering`] = { provider_calls: settledCalls - callsBefore, journal_entries: after.data.length };
  }
  async function conversationSteering(runtime) {
    const conversation = await request('POST', '/v1/conversations', {});
    pendingGate = gate();
    const currentGate = pendingGate, callsBefore = calls.length;
    const ledgerBefore = await (await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n');
    const initial = `HELD_MANAGEMENT_INPUT_CONVERSATION_${runtime}`, steered = `CONVERSATION_ACCEPTED_DURING_PROVIDER_IO_${runtime}`;
    const response = await request('POST', '/v1/responses', { model: agent.id, conversation: conversation.id, input: initial, background: true });
    db = await mf.getD1Database('DB');
    const selected = await db.prepare('SELECT session_id FROM response_routes WHERE id=?').bind(response.id).first('session_id');
    assert.ok(selected);
    const timeout = setTimeout(() => currentGate.entered(), 10000);
    try {
      await currentGate.started;
      assert.equal(currentGate.used, true, `${runtime}: Conversation model I/O must be pending`);
      const accepted = await request('POST', `/v1/sessions/${selected}/messages`, { content: steered, messages: [], stream: false });
      assert.deepEqual(Object.keys(accepted).sort(), ['input_revision', 'queued']);
      assert.equal(accepted.queued, true);
      const during = await request('GET', `/v1/sessions/${selected}/messages?limit=100`);
      assert.equal(during.data.filter(entry => entry.message.content === steered).length, 1,
        `${runtime}: Conversation steering is in the accepted journal before provider completion`);
    } finally { clearTimeout(timeout); currentGate.release(); }
    let completed;
    for (let attempt = 0; attempt < 100; attempt++) {
      completed = await request('GET', `/v1/responses/${response.id}`);
      if (['completed', 'failed', 'cancelled', 'incomplete'].includes(completed.status)) break;
      assert.ok(attempt < 99, `${runtime}: Conversation run must finish`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
    const after = await request('GET', `/v1/sessions/${selected}/messages?limit=100`);
    assert.equal(after.data.filter(entry => entry.message.content === initial).length, 1);
    assert.equal(after.data.filter(entry => entry.message.content === steered).length, 1);
    const items = await request('GET', `/v1/conversations/${conversation.id}/items?order=asc&limit=100`);
    const acceptedItems = items.data.filter(item => item.role === 'user' && (typeof item.content === 'string' ? item.content : item.content.map(part => part.text ?? '').join('')) === steered);
    assert.equal(acceptedItems.length, 1, `${runtime}: Conversation commit contains the funded accepted steering exactly once`);
    const heldCapacity = await db.prepare("SELECT COUNT(*) AS n FROM conversation_response_capacity WHERE response_id=? AND state='reserved'").bind(response.id).first('n');
    assert.equal(heldCapacity, 0, `${runtime}: terminal Conversation converts its input capacity`);
    const settledCalls = calls.length;
    assert.equal(settledCalls - callsBefore, 2, `${runtime}: one held model round and one round accepting steering`);
    assert.equal(calls.at(-1).messages.filter(message => message.content === steered).length, 1, `${runtime}: the next model round receives the accepted input exactly once`);
    const ledgerAfter = await (await mf.getD1Database('DB')).prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n');
    assert.equal(ledgerAfter - ledgerBefore, 2, `${runtime}: exactly two model receipts are settled`);
    await request('DELETE', `/v1/sessions/${selected}`);
    const options = runtime === 'rust' ? convertV4MiniflareOptions({ ...common, bindings: { ...common.bindings, BUILD_ID: 'cold-conversation-rust' }, modulesRoot: rustBuild, modules: rustModules })
      : convertV4MiniflareOptions({ ...common, bindings: { ...common.bindings, BUILD_ID: 'cold-conversation-native' }, modulesRoot: directory, modules: [{ type: 'ESModule', path: entry }, ...await assets.modules(directory)] });
    await mf.setOptions(options);
    const cold = await request('GET', `/v1/conversations/${conversation.id}/items?order=asc&limit=100`);
    assert.deepEqual(cold, items, `${runtime}: cold Conversation retains the same accepted input and final output`);
    assert.equal(calls.length, settledCalls, `${runtime}: cold Conversation observation cannot dispatch a model`);
    report[`${runtime}_conversation_steering`] = { provider_calls: settledCalls - callsBefore, item_count: items.data.length };
  }
  if (artifactAvailable) { await collect('rust'); await activeSteering('rust'); await conversationSteering('rust'); await mf.setOptions(nativeOptions); }
  else t.diagnostic('Native expectations remain enabled; set RUST_WORKER_BUILD_DIR to check the original Rust oracle too');
  await collect('typescript');
  await activeSteering('typescript');
  await conversationSteering('typescript');
  await writeFile(path.join(directory, 'management-report.json'), JSON.stringify(report, null, 2) + '\n');
  const expected = [
    ['missing-agent-invalid-object',400,'invalid_request_error','Agent configuration must be an object',0],
    ['missing-agent-unknown-field',400,'invalid_request_error','Unknown agent configuration field',0],
    ['missing-agent-sessions-method',405,'method_not_allowed','Method not allowed',0],
    ['usage-extra',404,'not_found','Route not found',0],
    ['sessions-extra',404,'not_found','Route not found',0],
    ['append-null-content',200,undefined,undefined,1],
    ['append-empty-tool-fields',200,undefined,undefined,1],
    ['append-explicit-empty',200,undefined,undefined,1],
    ['chat-string-stream',400,'invalid_request_error','Request body is not valid for this endpoint',0],
    ['chat-pinned-temperature',400,'invalid_request_error','Generation parameters, tools, and instructions are pinned by the agent configuration',0],
    ['chat-missing-explicit-session',404,'not_found','Session not found',0],
    ['append-string-stream',400,'invalid_request_error','Request body is not valid for this endpoint',0],
  ];
  for (const runtime of ['rust', 'typescript'].filter(name => report[name])) {
    const rows = report[runtime];
    assert.deepEqual(rows.map(row => [row.label,row.status,row.code,row.message,row.provider_calls]),expected,`${runtime}: exact public management decision and provider dispatch count`);
    assert.ok(rows.every(row => row.session_delta === 0), `${runtime}: validation and explicit Session selection do not create Sessions`);
    assert.ok(rows.every(row => row.content_type === 'application/json'), `${runtime}: validation cannot turn a mistyped stream flag into SSE`);
  }
});
