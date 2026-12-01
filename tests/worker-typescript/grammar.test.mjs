import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('native recursive Lark input validator matches the original byte-parser language', { timeout: 30000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/lark-journey-'));
  const source = path.join(directory, 'fixture.ts'), bundle = path.join(directory, 'fixture.mjs');
  await writeFile(source, `import { compileLark } from ${JSON.stringify(path.join(root, 'apps/worker/src/grammar.ts'))};
export default { async fetch(req) { const body=await req.json(); try {const grammar=compileLark(body.grammar);const start=Date.now(); const accepted=body.inputs.map(input=>grammar.accepts(input));return Response.json({compiled:true,accepted,elapsed_ms:Date.now()-start});}catch(error){return Response.json({compiled:false,code:error.code,message:error.message});} } };`);
  const built = spawnSync(process.execPath, [path.join(root, 'node_modules/esbuild/bin/esbuild'), source, '--bundle', '--format=esm', '--platform=browser', `--outfile=${bundle}`], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: bundle }], modulesRoot: directory, compatibilityDate: '2026-10-23' }));
  t.after(() => mf.dispose());
  const corpus = JSON.parse(await readFile(path.join(root, 'tests/fixtures/lark-conformance.json'), 'utf8'));
  for (const item of corpus.cases) {
    const response = await mf.dispatchFetch('https://grammar/validate', { method: 'POST', body: JSON.stringify(item) });
    const result = await response.json();
    assert.equal(result.compiled, item.expected.compiled, `${item.name}: ${JSON.stringify(result)}`);
    if (item.expected.compiled) assert.deepEqual(result.accepted, item.expected.accepted, item.name);
  }
  const measured = await mf.dispatchFetch('https://grammar/validate', { method: 'POST', body: JSON.stringify({ grammar: 'start: /[a-z]+/', inputs: ['x'.repeat(65536)] }) });
  const result = await measured.json();
  assert.equal(result.compiled, true);
  assert.deepEqual(result.accepted, [true]);
  t.diagnostic(`Native workerd 64-KiB lexeme recognition: ${result.elapsed_ms} ms`);
  for (const [grammar, input] of [['start: A\nA: /[a-z]+/ & /x.*/', 'x'.repeat(65536)], ['start: A\nA: \"x\" (~\"stop\") \"!\"', 'x' + 'a'.repeat(65534) + '!']]) {
    const response = await mf.dispatchFetch('https://grammar/validate', { method: 'POST', body: JSON.stringify({ grammar, inputs: [input] }) });
    const value = await response.json();
    assert.equal(value.compiled, true); assert.deepEqual(value.accepted, [true]);
    t.diagnostic(`Native workerd 64-KiB boolean lexeme recognition: ${value.elapsed_ms} ms`);
  }
});
