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

test('actual Rust WASM state remains readable and continuable after a native TypeScript module replacement', {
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
      const content = calls.length === 1 ? 'Rust preserved migration token 雪-42.' : 'TypeScript continued migration token 雪-42.';
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00001,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };
      return new Response(`data: ${JSON.stringify({ id: `migration-provider-${calls.length}`, model: model.model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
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
  const agent = await request('POST', '/v1/agents', { name: 'Actual language migration', instructions: 'Pinned migration instructions remain exact.', model, tools: [], workspace: false }, 201);
  const session = await request('POST', `/v1/agents/${agent.id}/sessions`, {}, 201);
  const payload = { model: agent.id, input: 'Remember migration token 雪-42.', stream: false };
  const headers = { 'X-Agents-Session': session.id, 'Idempotency-Key': 'actual-rust-response' };
  const original = await request('POST', '/v1/responses', payload, 200, headers);
  assert.equal(original.status, 'completed');
  assert.equal(original.output[0].content[0].text, 'Rust preserved migration token 雪-42.');
  assert.equal(calls.length, 1);
  const originalJournal = await request('GET', `/v1/sessions/${session.id}/messages?limit=100`);
  const originalSnapshot = await db.prepare('SELECT config_snapshot_json FROM sessions WHERE id=?').bind(session.id).first('config_snapshot_json');
  const fileBytes = 'Rust R2 bytes survive cutover 雪 🐾';
  const uploaded = await mf.dispatchFetch(`${origin}/v1/files?filename=migration.txt&purpose=user_data`, { method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'text/plain', 'Content-Length': `${Buffer.byteLength(fileBytes)}`, 'X-Content-Sha256': hash(fileBytes) }, body: fileBytes });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  const file = await uploaded.json();

  const login = await mf.dispatchFetch(`${origin}/auth/login`, { redirect: 'manual' });
  assert.equal(login.status, 302, await login.clone().text());
  const authorization = new URL(login.headers.get('Location'));
  const callback = new URL(`${origin}/auth/callback`);
  callback.searchParams.set('state', authorization.searchParams.get('state'));
  callback.searchParams.set('iss', 'https://identity.test');
  callback.searchParams.set('code', identity.authorization(authorization));
  const loggedIn = await mf.dispatchFetch(callback.toString(), { headers: { Cookie: login.headers.get('Set-Cookie').split(';')[0] }, redirect: 'manual' });
  assert.equal(loggedIn.status, 302, await loggedIn.clone().text());
  const browserCookie = loggedIn.headers.getSetCookie().find(value => value.startsWith('__Host-magents_session=')).split(';')[0];
  const browserRead = async () => {
    const response = await mf.dispatchFetch(`${origin}/v1/account`, { headers: { Cookie: browserCookie, Origin: origin } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  async function readEvents(after) {
    const response = await mf.dispatchFetch(`${origin}/v1/responses/${original.id}?stream=true${after === undefined ? '' : `&starting_after=${after}`}`, { headers: { Authorization: `Bearer ${key}` } });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.text()).split(/\r?\n\r?\n/).flatMap(frame => {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      return !data || data === '[DONE]' ? [] : [JSON.parse(data)];
    });
  }
  const originalEvents = await readEvents();
  assert.equal(originalEvents.at(-1).type, 'response.completed');
  const browserBefore = await browserRead();
  const originalLedger = await db.prepare("SELECT l.id,l.event_key,l.amount_microusd FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id='migration-owner' ORDER BY l.id").all();

  await mf.setOptions(convertV4MiniflareOptions({ ...common, modulesRoot: path.dirname(nativeEntry), modules: await nativeWorkerModules(nativeEntry) }));
  db = await mf.getD1Database('DB');
  const restored = await request('GET', `/v1/responses/${original.id}`);
  for (const field of ['id', 'object', 'created_at', 'status', 'model', 'instructions', 'previous_response_id', 'output', 'usage', 'metadata', 'tools']) {
    assert.deepEqual(restored[field], original[field], `Existing response ${field} must survive module replacement`);
  }
  assert.equal(calls.length, 1, 'Reading old persisted state must not contact the model');
  assert.deepEqual(await request('GET', `/v1/sessions/${session.id}/messages?limit=100`), originalJournal);
  assert.equal(await db.prepare('SELECT config_snapshot_json FROM sessions WHERE id=?').bind(session.id).first('config_snapshot_json'), originalSnapshot, 'Read-only cutover cannot rewrite the admission snapshot');
  assert.deepEqual((await db.prepare("SELECT l.id,l.event_key,l.amount_microusd FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id='migration-owner' ORDER BY l.id").all()).results, originalLedger.results);
  const restoredEvents = await readEvents();
  assert.deepEqual(restoredEvents.map(event => [event.type, event.sequence_number]), originalEvents.map(event => [event.type, event.sequence_number]), 'Persisted Rust event identities must remain replayable');
  assert.equal(restoredEvents.at(-1).response.id, original.id);
  assert.equal(restoredEvents.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join(''), 'Rust preserved migration token 雪-42.');
  const cursor = originalEvents.at(-1).sequence_number - 2;
  assert.deepEqual((await readEvents(cursor)).map(event => event.sequence_number), originalEvents.filter(event => event.sequence_number > cursor).map(event => event.sequence_number));
  const content = await mf.dispatchFetch(`${origin}/v1/files/${file.id}/content`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(content.status, 200);
  assert.equal(await content.text(), fileBytes);
  const browserAfter = await browserRead();
  assert.equal(browserAfter.account_id, browserBefore.account_id);
  assert.equal(browserAfter.csrf_token, browserBefore.csrf_token, 'Rust-persisted encrypted OAuth credentials must decrypt with unchanged session binding');
  assert.equal(identity.grants.authorization_code, 1);
  assert.equal(identity.grants.refresh_token, 1, 'A module swap must not replay or unnecessarily rotate a fresh refresh credential');

  const replay = await request('POST', '/v1/responses', payload, 200, headers);
  assert.equal(replay.id, original.id);
  assert.equal(calls.length, 1, 'Original Rust idempotency keys must retain their execution identity');
  const continued = await request('POST', '/v1/responses', { model: agent.id, previous_response_id: original.id, input: 'Continue from the saved migration token.' }, 200, { 'Idempotency-Key': 'native-after-rust' });
  assert.equal(continued.status, 'completed');
  assert.equal(continued.output[0].content[0].text, 'TypeScript continued migration token 雪-42.');
  assert.equal(calls.length, 2);
  assert.ok(JSON.stringify(calls[1]).includes('Pinned migration instructions remain exact.'));
  assert.ok(JSON.stringify(calls[1]).includes('Remember migration token 雪-42.'));
  assert.ok(JSON.stringify(calls[1]).includes('Rust preserved migration token 雪-42.'));
  assert.deepEqual((await db.prepare("SELECT amount_microusd FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id='migration-owner' AND l.resource='model' ORDER BY l.created_at,l.id").all()).results.map(row => row.amount_microusd), [10, 10]);
  await writeFile(path.join(root, '.temp/worker-typescript/migration.json'), JSON.stringify({
    reference_source: process.env.RUST_WORKER_REFERENCE_SOURCE ?? null,
    rust_wasm_sha256: hash(await readFile(path.join(rustBuild, 'index_bg.wasm'))), native_bundle_sha256: hash(await readFile(nativeEntry)),
    fixture: 'actual-rust-wasm-to-native-typescript-same-storage', session_id: session.id, original_response_id: original.id,
    continued_response_id: continued.id, file_id: file.id, provider_actions: calls.length,
  }, null, 2));
});
