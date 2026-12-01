import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { nativeWorkerModules } from './bundle.mjs';
import { createBrowserPrincipal } from '../worker/browser-principal.mjs';
import { createHostedImageProviderFixture, createHostedByokImageFixture, hostedImagePng, hostedImageProfile } from '../worker/hosted-image-journey.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://agents.test';
const model = { provider: 'openrouter', model: 'image-test-outer', context_window: 32768, max_output_tokens: 512 };
async function migrations(db) {
  for (const filename of (await readdir(path.join(root, 'migrations'))).filter(v => v.endsWith('.sql')).sort()) {
    const source = await readFile(path.join(root, 'migrations', filename), 'utf8');
    const parsed = spawnSync('python3', ['-c', 'import sys,sqlite3,json\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'], { input: source, encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr);
    await db.batch(JSON.parse(parsed.stdout).map(sql => db.prepare(sql)));
  }
}
test('native hosted image: paid generation, owned endpoint, previews and unknown-effect fence', { timeout: 90000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/native-image-'));
  const previous = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = directory;
  t.after(() => { for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const entry = path.join(root, '.temp/worker-typescript/bundle/index.js');
  const deployed = JSON.parse(await readFile(path.join(root, 'wrangler.jsonc'), 'utf8'));
  const encryptionKey = randomBytes(32), platform = createHostedImageProviderFixture(), owned = createHostedByokImageFixture();
  let mode = 'platform', outerCalls = 0, previewPosts = 0;
  const traceHops = [];
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: await nativeWorkerModules(entry), modulesRoot: path.dirname(entry), compatibilityDate: '2026-10-23',
    compatibilityFlags: ['enable_request_signal'], resourcePersistencePath: path.join(directory, 'state'),
    d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
    durableObjects: Object.fromEntries([['SESSIONS', 'Session'], ['SESSION_4G', 'Session4G'], ['AUTH_SESSIONS', 'AuthSession'], ['CONVERSATION_STATE', 'ConversationState'], ['MODEL_OPERATIONS', 'ModelOperation'], ['FILE_INGEST', 'FileIngest']].map(([name, className]) => [name, { className, useSQLite: true }])),
    bindings: { ENVIRONMENT: 'test', APP_ORIGIN: origin, ALLOWED_ORIGIN: origin, DATA_ENCRYPTION_KEY: encryptionKey.toString('base64url'), IDENTITY_ISSUER: 'https://identity.test', IDENTITY_WEB_CLIENT_ID: 'test-dashboard', IDENTITY_NATIVE_CLIENT_ID: 'test-native', IDENTITY_REDIRECT_URI: `${origin}/auth/callback`, IDENTITY_NATIVE_REDIRECT_URI: 'http://127.0.0.1/callback', BILLING_PRODUCT_ID: 'agents', BILLING_MODE: 'test', DEFAULT_PROVIDER: model.provider, DEFAULT_MODEL: model.model, MODEL_REGISTRY_JSON: JSON.stringify([model]), MODEL_PRICING_JSON: JSON.stringify({ 'openrouter/image-test-outer': { input_microusd_per_million: 300000, cached_input_microusd_per_million: 6000, output_microusd_per_million: 1200000, revision: 'image-outer-fixture' } }), RESOURCE_PRICING_JSON: deployed.env.staging.vars.RESOURCE_PRICING_JSON, OPENROUTER_API_KEY: 'synthetic-platform-image-key', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000', RUN_RESOURCE_RESERVATION_MICROUSD: '20000', HOSTED_TOOL_RUNTIMES: 'image_generation', IMAGE_GENERATION_PROFILE_JSON: JSON.stringify(hostedImageProfile) },
    outboundService: async req => {
      traceHops.push({ target: req.url, traceparent: req.headers.get('traceparent') });
      if (['https://openrouter.ai/api/v1/chat/completions', 'https://image-outer.example.com/chat/completions'].includes(req.url)) {
        const body = await req.json(); outerCalls++;
        assert.equal(body.stream, true);
        const tool = body.messages.some(message => message.role === 'tool');
        const message = tool ? { content: 'Image operation recorded.' } : { tool_calls: [{ index: 0, id: 'call-native-image', type: 'function', function: { name: '__agents_image_generation', arguments: JSON.stringify({ prompt: 'A small kawaii picture.' }) } }] };
        return new Response(`data: ${JSON.stringify({ id: `outer-${outerCalls}`, choices: [{ index: 0, delta: message, finish_reason: tool ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104, cost: 0.00001 } })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (req.url === 'https://previews.example.com/v1/images/generations') {
        previewPosts++;
        const body = await req.json(); assert.equal(body.stream, true); assert.equal(body.partial_images, 2);
        const frame = value => `data: ${JSON.stringify(value)}\n\n`;
        return new Response(frame({ type: 'image_generation.partial_image', partial_image_index: 0, b64_json: hostedImagePng }) + frame({ type: 'image_generation.partial_image', partial_image_index: 1, b64_json: hostedImagePng }) + frame({ type: 'image_generation.completed', id: 'partial-known', b64_json: hostedImagePng, output_format: 'png', usage: { cost: '0.001' } }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (mode === 'funded' && req.url === 'https://openrouter.ai/api/v1/images') {
        await db.prepare("CREATE TRIGGER native_image_wallet_lock AFTER UPDATE ON usage_accounts WHEN NEW.account_id='native-image-funded' AND NEW.budget_microusd!=NEW.spent_microusd+NEW.reserved_microusd BEGIN UPDATE usage_accounts SET budget_microusd=NEW.spent_microusd+NEW.reserved_microusd WHERE account_id=NEW.account_id; END").run();
        await db.prepare("UPDATE usage_accounts SET budget_microusd=spent_microusd+reserved_microusd WHERE account_id='native-image-funded'").run();
      }
      let response = await platform.handle(req) ?? await owned.handle(req);
      if (req.url === 'https://openrouter.ai/api/v1/images' && ['fixed-fee', 'rejected', 'invalid-raster'].includes(mode)) { const value = await response.json(); if (mode === 'fixed-fee') delete value.usage; if (mode === 'invalid-raster') value.data[0].b64_json = Buffer.from('not an image').toString('base64'); response = mode === 'rejected' ? Response.json({ error: { code: 400, message: 'fixture rejection' } }, { status: 400 }) : Response.json(value); }
      assert.ok(response, `Undeclared image fixture endpoint ${req.url}, mode=${mode}`);
      return response;
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB'); await migrations(db);
  async function request(principal, method, endpoint, body, expected = 200, headers = {}) {
    const response = await mf.dispatchFetch(`${origin}${endpoint}`, { method, headers: { Authorization: `Bearer ${principal.apiKey}`, 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text(); assert.equal(response.status, expected, `${endpoint}: ${text}`); return text ? JSON.parse(text) : null;
  }
  async function principalFor(name, service) {
    const principal = await createBrowserPrincipal({ mf, db, encryptionKey, owner: `native-image-${name}` });
    const agent = await request(principal, 'POST', '/v1/agents', { name, model, tools: [], workspace: false, tool_services: { image_generation: service } }, 201);
    return { principal, agent };
  }
  await t.test('platform result uses canonical owner blobs and survives File deletion', async () => {
    const { principal, agent } = await principalFor('platform', { provider: 'platform' });
    const body = { model: agent.id, input: 'Generate.', tools: [{ type: 'image_generation' }] };
    const result = await request(principal, 'POST', '/v1/responses', body, 200, { 'Idempotency-Key': 'native-image-platform', traceparent: `00-${traceId}-00f067aa0ba902b7-03` });
    const image = result.output.find(item => item.type === 'image_generation_call'); assert.ok(image); assert.equal(image.status, 'completed'); assert.equal(image.result, hostedImagePng); assert.equal(image._image_blob, undefined);
    assert.equal(platform.state.calls.length, 1); assert.equal(outerCalls, 2);
    assert.equal(traceHops.length, 3);
    for (const hop of traceHops) { assert.match(hop.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/); assert.equal(hop.traceparent.split('-')[1], traceId); assert.notEqual(hop.traceparent.split('-')[2], '00f067aa0ba902b7'); }
    assert.equal(new Set(traceHops.map(hop => hop.traceparent.split('-')[2])).size, 3, 'Each trusted provider operation owns a fresh child span');
    const charges = (await db.prepare("SELECT CAST(l.amount_microusd AS TEXT) amount FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id=? AND l.unit='generated_image'").bind(principal.owner).all()).results;
    assert.deepEqual(charges.map(row => row.amount), ['18000']);
    const blobs = await db.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND kind='image' AND status='ready'").bind(principal.owner).all(); assert.equal(blobs.results.length, 1);
    const frame = await db.prepare('SELECT descriptor_json FROM provider_response_frames WHERE account_id=?').bind(principal.owner).first();
    const ciphertext = await (await (await mf.getR2Bucket('WORKSPACES')).get(JSON.parse(frame.descriptor_json).key)).text();
    assert.ok(!ciphertext.includes(hostedImagePng)); assert.match(ciphertext, /^[A-Za-z0-9_-]+$/); assert.equal(Buffer.from(ciphertext, 'base64url')[0], 1);
    const files = await request(principal, 'GET', '/v1/files'); assert.equal(files.data.length, 1);
    await request(principal, 'DELETE', `/v1/files/${files.data[0].id}`);
    assert.equal((await request(principal, 'GET', `/v1/responses/${result.id}`)).output.find(item => item.type === 'image_generation_call').result, hostedImagePng);
    assert.equal((await request(principal, 'POST', '/v1/responses', body, 200, { 'Idempotency-Key': 'native-image-platform' })).id, result.id);
    assert.equal(platform.state.calls.length, 1);
  });
  await t.test('owned minimal endpoint charges zero platform image credit and preflights controls', async () => {
    mode = 'owned';
    const principal = await createBrowserPrincipal({ mf, db, encryptionKey, owner: 'native-image-owned' });
    const key = await principal.browser('POST', '/v1/provider-keys', { protocol: 'openai', base_url: owned.baseUrl, api_key: owned.key }, 201);
    const agent = await request(principal, 'POST', '/v1/agents', { name: 'owned', model, tools: [], tool_services: { image_generation: { provider: 'openai_images', credential_id: key.id, model: owned.model } } }, 201);
    const result = await request(principal, 'POST', '/v1/responses', { model: agent.id, input: 'Generate owned.', tools: [{ type: 'image_generation' }] });
    assert.equal(result.output.find(item => item.type === 'image_generation_call').result, hostedImagePng); assert.equal(owned.state.calls.length, 1);
    const charges = (await db.prepare("SELECT CAST(l.amount_microusd AS TEXT) amount FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id=? AND l.unit='generated_image'").bind(principal.owner).all()).results;
    assert.deepEqual(charges.map(row => row.amount), ['0']);
    const before = outerCalls;
    for (const options of [{ partial_images: 1 }, { size: '1024x1024' }, { background: 'transparent' }]) await request(principal, 'POST', '/v1/responses', { model: agent.id, input: 'Unsupported.', tools: [{ type: 'image_generation', ...options }] }, 400);
    assert.equal(outerCalls, before); assert.equal(owned.state.calls.length, 1);
  });
  await t.test('partial images hydrate distinct retained events', async () => {
    mode = 'partial';
    const principal = await createBrowserPrincipal({ mf, db, encryptionKey, owner: 'native-image-partial' });
    const key = await principal.browser('POST', '/v1/provider-keys', { protocol: 'openai', base_url: 'https://previews.example.com/v1', api_key: 'synthetic-preview-key' }, 201);
    const agent = await request(principal, 'POST', '/v1/agents', { name: 'partial', model, tools: [], tool_services: { image_generation: { provider: 'openai_images', credential_id: key.id, model: 'preview-model', capabilities: { version: 1, partial_images: 2 } } } }, 201);
    const response = await mf.dispatchFetch(`${origin}/v1/responses`, { method: 'POST', headers: { Authorization: `Bearer ${principal.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: agent.id, input: 'Preview.', stream: true, tools: [{ type: 'image_generation', partial_images: 2 }] }) });
    const wire = await response.text(); assert.equal(response.status, 200, wire);
    const events = wire.split('\n\n').map(block => block.split('\n').find(line => line.startsWith('data: '))).filter(Boolean).map(line => JSON.parse(line.slice(6)));
    const partials = events.filter(event => event.type === 'response.image_generation_call.partial_image'); assert.equal(partials.length, 2); assert.deepEqual(partials.map(event => event.partial_image_index), [0, 1]); assert.ok(partials.every(event => event.partial_image_b64 === hostedImagePng && event._image_blob === undefined));
    const final = events.findLast(event => event.type === 'response.completed'); assert.ok(final, wire); assert.equal(final.response.output.find(item => item.type === 'image_generation_call').result, hostedImagePng); assert.equal(previewPosts, 1);
  });
  for (const [name, status, amount] of [['fixed-fee', 'completed', '18000'], ['rejected', 'failed', '0'], ['invalid-raster', 'failed', '18000']]) await t.test(`known image service evidence settles ${name} without inventing unknown costs`, async () => {
    mode = name; platform.state.mode = 'inline';
    const { principal, agent } = await principalFor(name, { provider: 'platform' });
    const result = await request(principal, 'POST', '/v1/responses', { model: agent.id, input: 'Known evidence.', tools: [{ type: 'image_generation' }] });
    assert.equal(result.output.find(item => item.type === 'image_generation_call').status, status);
    const ledger = (await db.prepare("SELECT CAST(l.amount_microusd AS TEXT) amount,l.quantity,r.state FROM usage_ledger l JOIN usage_reservations r ON r.id=l.reservation_id WHERE r.account_id=? AND l.unit='generated_image'").bind(principal.owner).all()).results;
    assert.deepEqual(ledger.map(row => row.amount), [amount]); assert.equal(ledger[0].state, 'settled'); if (name === 'rejected') assert.equal(ledger[0].quantity, 0);
  });
  await t.test('ordinary store:false retains only a fixed private delivery lease after terminal', async () => {
    mode = 'private'; platform.state.mode = 'inline';
    const { principal, agent } = await principalFor('private', { provider: 'platform' });
    const result = await request(principal, 'POST', '/v1/responses', { model: agent.id, input: 'Private image.', store: false, tools: [{ type: 'image_generation' }] });
    assert.equal(result.output.find(item => item.type === 'image_generation_call').result, hostedImagePng);
    await request(principal, 'GET', `/v1/responses/${result.id}`, undefined, 404);
    const holders = (await db.prepare("SELECT kind,lease_until_ms FROM workspace_blob_refs WHERE account_id=? AND response_id=?").bind(principal.owner, result.id).all()).results;
    assert.deepEqual(holders.map(row => row.kind), ['image-delivery']);
    assert.ok(holders[0].lease_until_ms > Date.now() + 3500000 && holders[0].lease_until_ms <= Date.now() + 3600000);
    const files = await request(principal, 'GET', '/v1/files'); await request(principal, 'DELETE', `/v1/files/${files.data[0].id}`);
    assert.equal((await db.prepare("SELECT COUNT(*) count FROM workspace_blob_refs WHERE account_id=?").bind(principal.owner).first()).count, 1);
  });
  await t.test('original JSON image delivery uses prepaid reads at zero unreserved balance', async () => {
    mode = 'funded'; platform.state.mode = 'inline';
    const principal = await createBrowserPrincipal({ mf, db, encryptionKey, owner: 'native-image-funded' });
    const outer = await principal.browser('POST', '/v1/provider-keys', { protocol: 'openai', base_url: 'https://image-outer.example.com', api_key: 'synthetic-outer-key' }, 201);
    const agent = await request(principal, 'POST', '/v1/agents', { name: 'funded', model: { provider: 'byok', credential_id: outer.id, model: 'outer', context_window: 32768, max_output_tokens: 512 }, tools: [], tool_services: { image_generation: { provider: 'platform' } } }, 201);
    const result = await request(principal, 'POST', '/v1/responses', { model: agent.id, input: 'Deliver with prepaid credit.', tools: [{ type: 'image_generation' }] });
    assert.equal(result.output.find(item => item.type === 'image_generation_call').result, hostedImagePng);
    const available = await db.prepare('SELECT budget_microusd-spent_microusd-reserved_microusd AS available FROM usage_accounts WHERE account_id=?').bind(principal.owner).first('available'); assert.equal(available, 0);
    const reads = (await db.prepare("SELECT session_id,quantity FROM resource_observations WHERE account_id=? AND event_key LIKE 'image.original:%'").bind(principal.owner).all()).results; assert.ok(reads.length > 0); assert.ok(reads.every(row => row.session_id === null && row.quantity === '1'));
    await request(principal, 'GET', `/v1/responses/${result.id}`, undefined, 402);
    mode = 'platform';
  });
  await t.test('disconnected generation retains service hold and never repeats paid dispatch', async () => {
    mode = 'unknown'; platform.state.mode = 'disconnect';
    const { principal, agent } = await principalFor('unknown', { provider: 'platform' });
    const body = { model: agent.id, input: 'Uncertain result.', tools: [{ type: 'image_generation' }] };
    const before = platform.state.calls.length;
    const result = await request(principal, 'POST', '/v1/responses', body, 200, { 'Idempotency-Key': 'native-image-unknown' });
    const image = result.output.find(item => item.type === 'image_generation_call'); assert.ok(image); assert.equal(image.status, 'failed'); assert.equal(image.result, null);
    await request(principal, 'POST', '/v1/responses', body, 200, { 'Idempotency-Key': 'native-image-unknown' });
    assert.equal(platform.state.calls.length, before + 1);
    const hold = await db.prepare("SELECT state FROM usage_reservations WHERE account_id=? AND idempotency_key LIKE 'tool:image_generation:%'").bind(principal.owner).first(); assert.equal(hold.state, 'reserved');
  });
});
