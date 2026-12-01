import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createIdentityFixture } from './auth-journey.mjs';
import { createNativeSemanticsProvider, runNativeKnownFailure, runNativeRichStreaming,
  runNativeTypedToolFork } from './native-semantics-journey.mjs';
import { nativeWorkerModules } from '../worker-typescript/bundle.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const nativeBundle = process.env.TYPESCRIPT_WORKER_BUNDLE && path.resolve(root, process.env.TYPESCRIPT_WORKER_BUNDLE);
const build = nativeBundle ? path.dirname(nativeBundle) : path.resolve(root, process.env.WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');

async function migrate(db) {
  for (const name of (await readdir(path.join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort()) {
    const sql = await readFile(path.join(root, 'migrations', name), 'utf8');
    const parsed = spawnSync(process.env.PYTHON ?? 'python', ['-c',
      'import sys,sqlite3,json\ns: str=""; out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s): out.append(s); s=""\nassert not s.strip(), s\nprint(json.dumps(out))'],
    { input: sql, encoding: 'utf8' });
    assert.equal(parsed.status, 0, `${name}: ${parsed.stderr}`);
    await db.batch(JSON.parse(parsed.stdout).map(statement => db.prepare(statement)));
  }
}

test(`${nativeBundle ? 'native TypeScript' : 'compiled Rust'} Worker: native semantic streaming and typed historical tool forks`, { timeout: 75000 }, async t => {
  const encryptionKey = randomBytes(32);
  const identity = createIdentityFixture();
  const providers = createNativeSemanticsProvider();
  const providerStates = [];
  const register = providers.register.bind(providers);
  providers.register = (...args) => {
    const state = register(...args);
    providerStates.push({ name: args[0], state });
    return state;
  };
  const deployment = JSON.parse(await readFile(path.join(root, 'wrangler.jsonc'), 'utf8'));
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/native-semantics-'));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: nativeBundle ? await nativeWorkerModules(nativeBundle) : [
      { type: 'ESModule', path: path.join(build, 'worker/shim.mjs') },
      { type: 'ESModule', path: path.join(build, 'index.js') },
      { type: 'CompiledWasm', path: path.join(build, 'index_bg.wasm') },
    ],
    compatibilityDate: '2026-10-23', compatibilityFlags: ['enable_request_signal'],
    resourcePersistencePath: path.join(directory, 'storage'),
    d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
    durableObjects: {
      SESSIONS: { className: 'Session', useSQLite: true },
      AUTH_SESSIONS: { className: 'AuthSession', useSQLite: true },
      CONVERSATION_STATE: { className: 'ConversationState', useSQLite: true },
      MODEL_OPERATIONS: { className: 'ModelOperation', useSQLite: true },
    },
    ratelimits: Object.fromEntries(['INGRESS', 'ACCOUNT', 'MUTATION'].map((name, index) => [
      `${name}_RATE_LIMITER`, { namespace_id: String(index + 1), simple: { limit: 1000, period: 60 } },
    ])),
    bindings: {
      ENVIRONMENT: 'test', APP_ORIGIN: 'https://agents.test', ALLOWED_ORIGIN: 'https://agents.test',
      DATA_ENCRYPTION_KEY: encryptionKey.toString('base64url'),
      IDENTITY_ISSUER: 'https://identity.test', IDENTITY_WEB_CLIENT_ID: 'test-dashboard',
      IDENTITY_NATIVE_CLIENT_ID: 'test-native', IDENTITY_REDIRECT_URI: 'https://agents.test/auth/callback',
      IDENTITY_NATIVE_REDIRECT_URI: 'http://127.0.0.1/callback',
      IDENTITY_CLIENT_PRIVATE_JWK: JSON.stringify(identity.privateJwk),
      BILLING_PRODUCT_ID: 'agents', BILLING_MODE: 'test',
      MODEL_REGISTRY_JSON: '[]', MODEL_PRICING_JSON: '{}',
      RESOURCE_PRICING_JSON: deployment.env.staging.vars.RESOURCE_PRICING_JSON,
      RUN_RESOURCE_RESERVATION_MICROUSD: '20000', FREE_GRANT_BUDGET_MICROUSD_PER_DAY: '100000000',
    },
    async outboundService(request) {
      const response = await providers.handle(request);
      assert.notEqual(response, undefined, `Native fixtures must not access external services: ${new URL(request.url).origin}`);
      return response;
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await migrate(db);
  async function request(method, endpoint, body, expected = 200, bearer) {
    const response = await mf.dispatchFetch('https://agents.test' + endpoint, {
      method, headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.73' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${endpoint}: ${text}`);
    return JSON.parse(text);
  }
  const context = { mf, db, encryptionKey, request, providers };
  const receipts = {};
  const evidenceDirectory = nativeBundle ? '.temp/worker-typescript' : '.cache/v0.3-ci';
  await mkdir(path.join(root, evidenceDirectory), { recursive: true });
  const artifact = nativeBundle ? { fixture: 'actual-native-typescript-worker', bundle_sha256: createHash('sha256').update(await readFile(nativeBundle)).digest('hex') }
    : { fixture: 'actual-compiled-rust-worker', wasm_sha256: createHash('sha256').update(await readFile(path.join(build, 'index_bg.wasm'))).digest('hex') };
  const cases = [
    ['rich_stream', 'rich Unicode deltas precede a latched terminal and private reasoning stays private', runNativeRichStreaming],
    ['typed_fork', 'custom and namespace client results fork with exact return types and no replay', runNativeTypedToolFork],
    ['known_failure', 'a known failed native turn preserves usage and never becomes completed', runNativeKnownFailure],
  ];
  const filter = process.env.MAGENTS_NATIVE_SEMANTICS_CASE;
  const selected = cases.filter(([name]) => !filter || name === filter);
  assert.ok(selected.length, 'Unknown native semantic case selector');
  for (const spec of cases) await t.test(spec[1], { skip: !selected.includes(spec) }, async () => {
    try {
      receipts[spec[0]] = await spec[2](context);
      await writeFile(path.join(root, evidenceDirectory, `native-semantics-${spec[0]}.json`), JSON.stringify({
        ...artifact, status: 'passed', result: receipts[spec[0]], external_network_calls: 0,
      }, null, 2));
    } catch (error) {
      await writeFile(path.join(root, evidenceDirectory, `native-semantics-${spec[0]}-failure.json`), JSON.stringify({
        ...artifact, status: 'failed', error: String(error),
        providers: providerStates.map(({ name, state }) => ({ name, calls: state.calls, requests: state.requests })),
      }, null, 2));
      throw error;
    }
  });
  assert.deepEqual(Object.keys(receipts).sort(), selected.map(([name]) => name).sort(),
    'Do not publish a successful receipt after a failed subtest');
  await writeFile(path.join(root, evidenceDirectory, `native-semantics${filter ? `-${filter}` : ''}.json`), JSON.stringify({
    ...artifact,
    source: process.env.MAGENTS_TEST_EXPECTED_BUILD ?? process.env.GITHUB_SHA ?? null,
    external_network_calls: 0, ...receipts,
  }, null, 2));
});
