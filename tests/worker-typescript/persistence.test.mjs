import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import ts from 'typescript';

const transpile = (file) => ts.transpileModule(
  readFileSync(new URL(`../../apps/worker/src/${file}.ts`, import.meta.url), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
).outputText;
const worker = `
import { readChunks, readManyChunks, writeChunks, deleteChunks, readChunkJson, writeChunkJson } from './persistence.js';
import { stringifyJson } from './json.js';
const size = 256 * 1024;
export class State {
  constructor(ctx) { this.storage = ctx.storage; }

  async fetch(req) {
    const store = this.storage;
    switch (new URL(req.url).pathname) {
      case '/seed': {
        const rows = {
          session: { generation: 'v1', chunks: 2 },
          'session:v1:0': Array.from({ length: size }, (_, i) => i % 251),
          'session:v1:1': [255, 0, 11],
          empty: { generation: 'v1', chunks: 0, bytes: 0 },
          broken: { generation: 'v1', chunks: 1, bytes: 1 },
          malformed: { generation: 'v1', chunks: 1 },
          'malformed:v1:0': [-1],
          precise: { generation: 'v1', chunks: 1 },
          'precise:v1:0': Array.from(new TextEncoder().encode('{"a":9223372036854775807,"b":1.0}')),
        };
        for (let i = 0; i < 130; i++) {
          rows['journal:' + i] = { generation: 'v1', chunks: 1, bytes: 1 };
          rows['journal:' + i + ':v1:0'] = [i];
        }
        for (const [key, value] of Object.entries(rows)) await store.put(key, value);
        return new Response(null, { status: 204 });
      }
      case '/read': {
        const keys = Array.from({ length: 130 }, (_, i) => 'journal:' + i);
        const entries = await readManyChunks(store, ['session', 'unset', 'empty', ...keys]);
        const [large, missing, empty, ...journal] = entries;
        const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', large));
        return Response.json({
          digest: Array.from(sha),
          size: large.length,
          missing: missing === undefined,
          empty: empty.length,
          journal: journal.map(bytes => bytes[0]),
        });
      }
      case '/replace': {
        const replacement = new Uint8Array(size + 1).fill(251);
        await store.transaction(tx => writeChunks(tx, 'session', replacement));
        const index = await store.get('session');
        const first = await store.get('session:' + index.generation + ':0');
        const last = await store.get('session:' + index.generation + ':1');
        const restored = await readChunks(store, 'session');
        return Response.json({
          index,
          legacyGone: !(await store.get('session:v1:0')) && !(await store.get('session:v1:1')),
          format: [Array.isArray(first), first.length, Array.isArray(last), last],
          recovered: [restored.length, restored.at(-1)],
        });
      }
      case '/delete': {
        const index = await store.get('session');
        const deleted = await deleteChunks(store, 'session');
        return Response.json({
          deleted,
          indexGone: (await readChunks(store, 'session')) === undefined,
          tailGone: !(await store.get('session:' + index.generation + ':1')),
          repeated: await deleteChunks(store, 'session'),
        });
      }
      case '/precise': {
        const decoded = await readChunkJson(store, 'precise');
        await writeChunkJson(store, 'precise', decoded);
        return new Response(stringifyJson(await readChunkJson(store, 'precise')));
      }
      default:
        try {
          await readChunks(store, new URL(req.url).pathname.slice(1));
          return new Response('unexpected success');
        } catch (error) {
          return new Response(error.message, { status: 500 });
        }
    }
  }
}
export default {
  fetch(req, env) { return env.STATE.getByName('existing-session').fetch(req); },
};
`;

test('native codec reads and replaces legacy multi-part values on SQLite-backed Durable Objects', async () => {
  mkdirSync('.temp', { recursive: true });
  const directory = mkdtempSync(resolve('.temp/chunk-codec-'));
  const runtime = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2026-10-23',
    resourcePersistencePath: join(directory, 'storage'),
    modulesRoot: directory,
    modules: [
      { type: 'ESModule', path: join(directory, 'worker.js'), contents: worker },
      { type: 'ESModule', path: join(directory, 'persistence.js'), contents: transpile('persistence') },
      { type: 'ESModule', path: join(directory, 'json.js'), contents: transpile('json') },
    ],
    durableObjects: { STATE: { className: 'State', useSQLite: true } },
  }));
  try {
    const req = (path) => runtime.dispatchFetch(`http://fixture.test${path}`);
    assert.equal((await req('/seed')).status, 204);
    assert.equal(await (await req('/precise')).text(), '{"a":9223372036854775807,"b":1.0}');
    const binary = new Uint8Array(256 * 1024 + 3);
    for (let i = 0; i < binary.length - 3; i++) binary[i] = i % 251;
    binary.set([255, 0, 11], binary.length - 3);
    assert.deepEqual(await (await req('/read')).json(), {
      digest: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', binary))),
      size: binary.length,
      missing: true,
      empty: 0,
      journal: Array.from({ length: 130 }, (_, i) => i),
    });
    for (const [path, message] of [['/broken', 'session_chunk_missing'], ['/malformed', 'session_storage_corrupt']]) {
      const response = await req(path);
      assert.equal(response.status, 500);
      assert.equal(await response.text(), message);
    }
    const replaced = await (await req('/replace')).json();
    assert.match(replaced.index.generation, /^[a-f0-9]{32}$/);
    assert.equal(replaced.index.bytes, 256 * 1024 + 1);
    assert.equal(replaced.index.chunks, 2);
    assert.deepEqual(replaced.format, [true, 256 * 1024, true, [251]]);
    assert.deepEqual(replaced.recovered, [256 * 1024 + 1, 251]);
    assert.equal(replaced.legacyGone, true);
    assert.deepEqual(await (await req('/delete')).json(), {
      deleted: true, indexGone: true, tailGone: true, repeated: false,
    });
  } finally {
    await runtime.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
