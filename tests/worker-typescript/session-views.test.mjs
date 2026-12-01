import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { nativeWorkerModules } from './bundle.mjs';

const root = process.cwd();
const rust = path.resolve(process.env.RUST_WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');
const native = path.resolve(process.env.TYPESCRIPT_WORKER_BUNDLE ?? '.temp/worker-typescript/bundle/index.js');
const hasReference = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rust, name)));

test('source pages retain Rust byte budgets and cursors, while views keep weak conditional validators', { timeout: 60000 }, async t => {
  await readFile(native);
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/session-views-')), seed = path.join(directory, 'seed.mjs');
  await build({ stdin: { resolveDir: root, contents: `import{writeChunkJson}from'./apps/worker/src/persistence.ts';export class Session{constructor(state){this.state=state}async fetch(req){const data=await req.json();for(let i=0;i<data.journal.length;i++)await writeChunkJson(this.state.storage,'journal:'+i,data.journal[i]);await this.state.storage.put('journal:count',data.journal.length);await writeChunkJson(this.state.storage,'session.v1',{...data,journal:undefined,journal_count:data.journal.length});return Response.json({seeded:true})}}export default {fetch(){return new Response('fixture')}}` }, outfile: seed, bundle: true, format: 'esm', platform: 'browser' });
  const common = { name: 'session-views-contract', compatibilityDate: '2026-10-23', resourcePersistencePath: path.join(directory, 'state'), durableObjects: { SESSIONS: { className: 'Session', useSQLite: true } }, d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'], bindings: { ENVIRONMENT: 'test', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url') } };
  const mf = new Miniflare(convertV4MiniflareOptions({ ...common, modulesRoot: directory, modules: [{ type: 'ESModule', path: seed }] }));
  t.after(() => mf.dispose());
  const record = { id: 'session_views', owner_id: 'owner', agent_id: 'agent', status: 'idle', runtime_profile: 'basic1g', created_at_ms: Date.now(), last_input_at_ms: Date.now(), input_revision: 31, pinned: { agent_revision: 1, model: { provider: 'openrouter', model: 'legacy-model', context_window: 1000000, max_output_tokens: 1000 }, instructions: '', tools: [], skills: [], workspace: false, compaction_percent: 80 } };
  const journal = [{ role: 'user', content: '雪'.repeat(100000) }, ...Array.from({ length: 30 }, (_, index) => ({ role: 'user', content: `message${index}:` + 'x'.repeat(40000) }))];
  async function stub() { const namespace = await mf.getDurableObjectNamespace('SESSIONS'); return namespace.get(namespace.idFromName('owner:session_views')); }
  await (await stub()).fetch('https://session/seed', { method: 'POST', body: JSON.stringify({ record, messages: journal.slice(-2), journal, pending: [{ role: 'user', content: 'Pending user' }], pending_client_tools: [{ id: 'call_pending', type: 'function', function: { name: 'client_tool', arguments: '{}' } }], input_tokens: 120000, measured_messages: 2, compact_count: 1, archive_preparing: true }) });
  const prefix = `j1_${createHash('sha256').update(record.id).digest('hex').slice(0, 16)}_`;
  const cases = ['', `before=${prefix}19`, `after=${prefix}0`, `after=${prefix}1&limit=100`, `before=${prefix}0`, `after=${prefix}1f`, 'limit=0002'];
  const invalid = ['limit=+1', 'limit=%201', 'limit=1&limit=2', 'limit=4294967296', 'before=', 'after=', `after=${prefix}0&before=${prefix}1`, `before=${prefix}1&before=${prefix}2`, `after=${prefix}ffffffffffffffff`, 'unknown=1'];
  const versions = [['typescript', { modulesRoot: path.dirname(native), modules: await nativeWorkerModules(native) }]];
  if (hasReference) versions.unshift(['rust', { modulesRoot: rust, modules: [{ type: 'ESModule', path: path.join(rust, 'worker/shim.mjs') }, { type: 'ESModule', path: path.join(rust, 'index.js') }, { type: 'CompiledWasm', path: path.join(rust, 'index_bg.wasm') }] }]);
  const observations = new Map();
  for (const [name, options] of versions) {
    await mf.setOptions(convertV4MiniflareOptions({ ...common, ...options }));
    const pages = [];
    for (const query of cases) {
      const response = await (await stub()).fetch(`https://session/messages?${query}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('ETag'), null, 'Journal pages do not invent a new validator contract');
      pages.push(await response.json());
    }
    assert.equal(pages[0].data.length, 6);
    assert.equal(Buffer.byteLength(JSON.stringify(pages[0])), 240568);
    assert.deepEqual([pages[0].start, pages[0].end, pages[0].high_water], [25, 31, 31]);
    assert.equal(pages[2].data.length, 1, 'An oversized UTF-8 entry is never split or rejected');
    assert.ok(Buffer.byteLength(JSON.stringify(pages[2])) > 256 * 1024);
    const failures = [];
    for (const query of invalid) {
      const response = await (await stub()).fetch(`https://session/messages?${query}`);
      assert.equal(response.status, 400, `${name}: ${query}`);
      const failure = await response.json();
      assert.equal(failure.error.code, 'invalid_cursor');
      failures.push(failure);
    }
    const view = await (await stub()).fetch('https://session/view');
    assert.equal(view.status, 200);
    const value = await view.json(), etag = view.headers.get('ETag');
    assert.equal(value.message_count, 31, 'Compaction cannot shrink source message count');
    assert.equal(value.archive_pending, true);
    assert.equal(value.workspace_snapshot, null);
    assert.deepEqual(value.pending_local_calls, [{ call_id: 'call_pending', name: 'client_tool', arguments: '{}' }]);
    assert.equal(view.headers.get('Cache-Control'), 'private, no-store');
    for (const validator of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
      const repeated = await (await stub()).fetch('https://session/view', { headers: { 'If-None-Match': validator } });
      assert.equal(repeated.status, 304, `${name}: ${validator}`);
      assert.equal(await repeated.text(), '');
      assert.equal(repeated.headers.get('ETag'), etag);
    }
    const changed = await (await stub()).fetch('https://session/view', { headers: { 'If-None-Match': '"other"' } });
    assert.equal(changed.status, 200);
    observations.set(name, { pages, failures, value, etag });
  }
  if (hasReference) assert.deepEqual(observations.get('typescript'), observations.get('rust'), 'Same Rust source state has the same page, view and ETag after module replacement');
  const db = await mf.getD1Database('DB'), apiKey = 'mag_session_views_synthetic';
  await db.batch([
    db.prepare('CREATE TABLE api_keys (account_id TEXT, key_hash TEXT, revoked_at INTEGER, last_used_at INTEGER)'),
    db.prepare('CREATE TABLE sessions (account_id TEXT, id TEXT, config_snapshot_json TEXT)'),
    db.prepare('INSERT INTO api_keys VALUES(?,?,NULL,?)').bind('owner', createHash('sha256').update(apiKey).digest('base64url'), Math.floor(Date.now() / 1000)),
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').bind('owner', record.id, JSON.stringify(record)),
  ]);
  for (const validator of ['*', `W/${observations.get('typescript').etag}`, `"other", W/${observations.get('typescript').etag}`]) {
    const response = await mf.dispatchFetch(`https://agents.test/v1/sessions/${record.id}/view`, { headers: { Authorization: `Bearer ${apiKey}`, 'If-None-Match': validator } });
    assert.equal(response.status, 304, 'The authenticated edge preserves weak validators while forwarding to the actor');
    assert.equal(await response.text(), '');
  }
  const page = await mf.dispatchFetch(`https://agents.test/v1/sessions/${record.id}/messages`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(page.status, 200);
  assert.ok(Buffer.byteLength(await page.text()) < 1024 * 1024, 'The default public page fits the established CLI body budget');
});
