import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { publicImagePng } from '../worker/public-image-input-journey.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('native attachment document conversion uses exact platform text contract without inference', { timeout: 30000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/attachments-journey-'));
  const entry = path.join(directory, 'fixture.ts'), bundle = path.join(directory, 'fixture.mjs');
  await writeFile(entry, `import { extractDocumentText, inspectImage } from ${JSON.stringify(path.join(root, 'apps/worker/src/attachments.ts'))};
import { errorResponse, json } from ${JSON.stringify(path.join(root, 'apps/worker/src/util.ts'))};
export default { async fetch(req,env) { try { const bytes=new Uint8Array(await req.arrayBuffer()); return json(new URL(req.url).pathname==='/image'?inspectImage(bytes):{text:await extractDocumentText(env,bytes)}); } catch(error) { return errorResponse(error); } } };`);
  const built = spawnSync(process.execPath, [path.join(root, 'node_modules/esbuild/bin/esbuild'), entry, '--bundle', '--format=esm', '--platform=browser', `--outfile=${bundle}`, '--external:cloudflare:*'], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  let mode = 'success', conversions = 0;
  const observed = [];
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: bundle }], compatibilityDate: '2026-10-23', serviceBindings: {
    AI: async req => {
      conversions++;
      assert.equal(req.url, 'https://workers-binding.ai/to-everything/markdown/transformer');
      assert.equal(req.headers.get('Authorization'), null);
      const input = await req.json(); observed.push(input);
      assert.deepEqual(input.options, { conversionOptions: { output: { format: 'text' }, pdf: { metadata: false, images: { convert: false } }, docx: { images: { convert: false } } } });
      assert.equal(input.files.length, 1);
      const mimeType = mode === 'wrong-mime' ? 'image/png' : input.files[0].mimeType;
      const data = mode === 'empty' ? '' : 'Native document text: silver-lantern-513 雪';
      return Response.json({ result: [{ name: input.files[0].name, format: 'text', mimeType, data, tokens: 999999999 }] });
    },
  } }));
  t.after(() => mf.dispose());
  const pdf = await readFile(path.join(root, 'tests/fixtures/retrieval/text-layer.pdf'));
  const converted = await mf.dispatchFetch('https://fixture/extract', { method: 'POST', body: pdf });
  assert.equal(converted.status, 200);
  assert.deepEqual(await converted.json(), { text: 'Native document text: silver-lantern-513 雪' });
  assert.equal(observed[0].files[0].name, 'source.pdf');
  assert.equal(observed[0].files[0].mimeType, 'application/pdf');
  assert.deepEqual(Buffer.from(observed[0].files[0].data, 'base64'), pdf);
  for (const [next, code] of [['wrong-mime', 'file_search_document_mime_mismatch'], ['empty', 'file_search_document_text_limit']]) {
    mode = next;
    const response = await mf.dispatchFetch('https://fixture/extract', { method: 'POST', body: pdf });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, code);
  }
  const plain = await mf.dispatchFetch('https://fixture/extract', { method: 'POST', body: 'No rich-document conversion for plain text 雪.' });
  assert.deepEqual(await plain.json(), { text: null });
  assert.equal(conversions, 3, 'Text and unsupported binary never invoke a model/OCR fallback');
  const image = await mf.dispatchFetch('https://fixture/image', { method: 'POST', body: publicImagePng });
  assert.equal(image.status, 200);
  const metadata = await image.json();
  assert.equal(metadata.mime, 'image/png'); assert.ok(metadata.width > 0); assert.ok(metadata.height > 0);
  const corrupt = await mf.dispatchFetch('https://fixture/image', { method: 'POST', body: 'not an image' });
  assert.equal(corrupt.status, 400);
  assert.equal((await corrupt.json()).error.code, 'invalid_image_source');
});
