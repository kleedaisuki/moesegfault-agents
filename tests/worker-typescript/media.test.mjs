import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { decode, encode } from 'fast-png';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));

test('native media normalization matches archived image-rs Triangle and EXIF raster oracle', {timeout:90000}, async t=>{
  const directory=await mkdtemp(path.join(root,'.temp/media-native-')),entry=path.join(directory,'worker.mjs'),assets=staticWorkerAssets();
  await build({entryPoints:[path.join(root,'tests/worker-typescript/media-fixture.ts')],outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers'],loader:{'.gz':'binary'},plugins:[assets.plugin]});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:entry},...await assets.modules(directory)],modulesRoot:directory,compatibilityDate:'2026-10-23'}));
  t.after(()=>mf.dispose());
  const fixtureRoot=path.join(root,'tests/fixtures/media'),manifest=JSON.parse(await readFile(path.join(fixtureRoot,'manifest.json'),'utf8'));
  const measurements=[];
  for(const fixture of manifest.fixtures)await t.test(fixture.input,async()=>{
    const bytes=await readFile(path.join(fixtureRoot,fixture.input)),expected=decode(await readFile(path.join(fixtureRoot,fixture.reference)));
    const before=performance.now();
    const response=await mf.dispatchFetch('https://media.test/normalize',{method:'POST',body:`data:${fixture.mime};base64,${bytes.toString('base64')}`});
    const wire=await response.text();assert.equal(response.status,200,wire);assert.match(wire,/^data:image\/png;base64,/);
    const actual=decode(Buffer.from(wire.slice(wire.indexOf(',')+1),'base64'));
    assert.deepEqual([actual.width,actual.height,actual.channels,actual.depth],[expected.width,expected.height,expected.channels,expected.depth]);
    let maximum=0,different=0,total=0;
    for(let index=0;index<actual.data.length;index++){const error=Math.abs(actual.data[index]-expected.data[index]);maximum=Math.max(maximum,error);total+=error;if(error)different++;}
    measurements.push({format:fixture.input,width:actual.width,height:actual.height,elapsed_ms:Math.round(performance.now()-before),different_channels:different,max_difference:maximum,mean_difference:total/actual.data.length});
    assert.ok(maximum<=fixture.max_difference,`${fixture.input}: max raster difference ${maximum}, expected <=${fixture.max_difference}; changed ${different}/${actual.data.length} channels`);
  });
  await t.test('small low-detail views remain byte-identical without decoding or reencoding',async()=>{
    const png=encode({width:16,height:9,channels:3,depth:8,data:new Uint8Array(16*9*3).fill(7)}),wire=`data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    const response=await mf.dispatchFetch('https://media.test/normalize',{method:'POST',body:wire});assert.equal(response.status,200);assert.equal(await response.text(),wire);
  });
  console.log(JSON.stringify({event:'media.normalization.measurements',oracle:manifest.oracle,cases:measurements}));
});
