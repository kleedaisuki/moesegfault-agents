import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const root = fileURLToPath(new URL('../../', import.meta.url));
test('original MiniJinja 3.0.3 renderer corpus matches native workerd prompts', async t => {
  const corpus = JSON.parse(await readFile(path.join(root, 'tests/fixtures/prompts-minijinja.json'), 'utf8'));
  assert.equal(corpus.length, 40);
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/prompts-native-')), entry = path.join(directory, 'index.js');
  await build({ stdin: { resolveDir: root, contents: `
    import {resolvePrompt} from './apps/worker/src/prompts.ts';
    export default {async fetch(req){const cases=await req.json(),results=[];for(const item of cases){const template={instructions:item.source,variables:Object.fromEntries(Object.keys(item.values).map(k=>[k,'text'])),input:[]};const env={PROMPT_REGISTRY_JSON:JSON.stringify({format:1,prompts:[{owner:'owner',id:'audit',current:'1',versions:{'1':template}}]})};try{const resolved=await resolvePrompt(env,'owner',{model:'unused',prompt:{id:'audit',variables:item.values}});results.push({id:item.id,status:200,text:resolved.instructions})}catch(error){results.push({id:item.id,status:error.status??500,code:error.code??'internal_error'})}}return Response.json(results)}};
  ` }, outfile: entry, bundle: true, platform: 'neutral', format: 'esm', external: ['cloudflare:workers'] });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: entry }], modulesRoot: directory, compatibilityDate: '2026-10-23' }));
  t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://prompts.test/audit', { method: 'POST', body: JSON.stringify(corpus) });
  assert.equal(response.status, 200); const actual = await response.json();
  await writeFile(path.join(root, '.temp/prompts-reference/native-results.json'), JSON.stringify(actual, null, 2));
  for (const [index, item] of corpus.entries()) await t.test(item.id, () => { const {id,...outcome}=actual[index]; assert.equal(id,item.id); assert.deepEqual(outcome,item.expected); });
});
