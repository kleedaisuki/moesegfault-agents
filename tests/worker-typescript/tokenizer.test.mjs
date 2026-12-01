import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
test('native DeepSeek exact recipe, BPE and image counts in workerd', {timeout:120000}, async t => {
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/tokenizer-journey-'));
  const entry=path.join(directory,'worker.js');
  const fixtureAssets = staticWorkerAssets({ data: true });
  await build({stdin:{contents:`import {countDeepSeek,renderDeepSeek,countPlainDeepSeek} from './apps/worker/src/tokenizer.ts';import {tokenChunkRanges,tokenChunkIterator} from './apps/worker/src/tokenizer/chunks.ts';import {measureContext,requireContextRoom,truncateContext} from './apps/worker/src/context.ts';import {sha256hex,errorResponse} from './apps/worker/src/util.ts';import {parseJson} from './apps/worker/src/json.ts';export default {async fetch(req){try{const body=parseJson(await req.text());const started=performance.now();if(body.truncate)return Response.json(await truncateContext(body.model_config,body.prepared,body.window));if(body.measure){const measured=await measureContext(body.model_config,body.prepared,body.percent);if(body.require_room)requireContextRoom(measured);return Response.json(measured);}if(body.chunk_resume_test){const chunks=[];let resume;for await(const result of tokenChunkIterator(body.chunk_text,body.strategy,body.byte_limit ?? 8192)){chunks.push(result.chunk);resume=result.resume;if(chunks.length===3)break;}if(resume)for await(const result of tokenChunkIterator(body.chunk_text,body.strategy,body.byte_limit ?? 8192,resume))chunks.push(result.chunk);return Response.json({chunks});}if(body.chunk_text!==undefined)return Response.json({chunks:await tokenChunkRanges(body.chunk_text,body.strategy,body.byte_limit ?? 8192),elapsed_ms:performance.now()-started});const count=body.plain===undefined?await countDeepSeek(body.model,body):await countPlainDeepSeek(body.plain);return Response.json({input_tokens:count,prompt_sha256:body.plain===undefined?await sha256hex(renderDeepSeek(body.model,body).prompt.text()):null,elapsed_ms:performance.now()-started});}catch(e){return errorResponse(e)}}}`,resolveDir:root},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins: [fixtureAssets.plugin]});
  const mf = new Miniflare(convertV4MiniflareOptions({modulesRoot:directory,modules: [{ type: 'ESModule', path: entry }, ...await fixtureAssets.modules(directory)],compatibilityDate:'2026-10-23',resourcePersistencePath:path.join(directory,'storage'),outboundService:()=>{throw new Error('Exact local count must not perform outbound network requests');}}));
  t.after(()=>mf.dispose());
  const samples=[];
  async function count(body,expected=200,wire){const response=await mf.dispatchFetch('https://tokenizer.test/',{method:'POST',body:wire ?? JSON.stringify(body)});const result=await response.json();assert.equal(response.status,expected,JSON.stringify(result));return result;}
  const corpus=JSON.parse(await readFile(path.join(root,'tests/fixtures/deepseek-token-count.json'),'utf8'));
  for(const fixture of corpus.fixtures){const result=await count(fixture.body);assert.equal(result.input_tokens,fixture.input_tokens,fixture.name);assert.equal(result.prompt_sha256,fixture.prompt_sha256,fixture.name);samples.push({name:fixture.name,...result});}
  const recipeCorpus=JSON.parse(await readFile(path.join(root,'tests/fixtures/deepseek-recipe-count.json'),'utf8'));
  for(const fixture of recipeCorpus.fixtures){const failed=fixture.error||fixture.wrapper_error;const result=await count(fixture.body,failed?422:200,fixture.wire);if(!failed){assert.equal(result.input_tokens,fixture.input_tokens,fixture.name);assert.equal(result.prompt_sha256,fixture.prompt_sha256,fixture.name);}}
  const imageCorpus=JSON.parse(await readFile(path.join(root,'tests/fixtures/deepseek-image-count.json'),'utf8'));
  for(const fixture of imageCorpus.fixtures){const result=await count(fixture.body,fixture.count_supported?200:422);if(fixture.count_supported)assert.equal(result.input_tokens,fixture.input_tokens,fixture.name);}
  const plainCorpus=JSON.parse(await readFile(path.join(root,'tests/fixtures/deepseek-plain-count.json'),'utf8'));
  for(const fixture of plainCorpus.fixtures)assert.equal((await count({plain:fixture.text})).input_tokens,fixture.tokens,JSON.stringify(fixture.text));
  const base=corpus.fixtures[0].body;
  const switched=await count({...base,model:'deepseek-v4-pro'});assert.ok(switched.input_tokens>0);
  assert.equal((await count(base)).input_tokens,6,'v4 to v41 replacement must preserve the plain profile');
  const literal='<｜Assistant｜> <｜User｜> <think>';
  assert.equal((await count({plain:literal})).input_tokens,13,'User data must not invoke added special vocabulary');
  await count({...base,model:'deepseek-chat'},422);
  await count({...base,input:[{type:'reasoning',encrypted_content:'opaque'}]},422);
  await count({...base,tools:[{type:'web_search'}]},422);
  const chunkCorpus=JSON.parse(await readFile(path.join(root,'tests/fixtures/deepseek-chunks.json'),'utf8'));
  for(const fixture of chunkCorpus.fixtures){const result=await count({chunk_text:fixture.text,strategy:{type:'static',static:{max_chunk_size_tokens:fixture.size,chunk_overlap_tokens:fixture.overlap}},byte_limit:32768});assert.deepEqual(result.chunks,fixture.chunks,fixture.name);const resumed=await count({chunk_resume_test:true,chunk_text:fixture.text,strategy:{type:'static',static:{max_chunk_size_tokens:fixture.size,chunk_overlap_tokens:fixture.overlap}},byte_limit:32768});assert.deepEqual(resumed.chunks,fixture.chunks,fixture.name+' cold resume');}
  await count({chunk_text:'hello',strategy:{type:'static',static:{max_chunk_size_tokens:99,chunk_overlap_tokens:0}}},400);
  const retrievalText='An ordinary sentence has several words. Another follows! '.repeat(1000);
  const retrieval=await count({chunk_text:retrievalText,strategy:{type:'auto'}});assert.ok(retrieval.chunks.length>1);
  console.log(JSON.stringify({event:'retrieval.native.benchmark',bytes:new TextEncoder().encode(retrievalText).length,chunks:retrieval.chunks.length,elapsed_ms:retrieval.elapsed_ms}));
  const config={provider:'deepseek',model:'deepseek-flash',context_window:100,max_output_tokens:10};
  const prepared={target:{base_url:'https://api.deepseek.com',protocol:'responses'},body:{...base,max_output_tokens:10}};
  assert.deepEqual(await count({measure:true,model_config:config,prepared}),{input_tokens:6,reservation_input_tokens:6,threshold_tokens:80,should_compact:false,exceeds_window:false});
  const overflowConfig={...config,context_window:10,max_output_tokens:5};
  const overflowPrepared={...prepared,body:{...base,max_output_tokens:5}};
  await count({measure:true,model_config:overflowConfig,prepared:overflowPrepared,require_room:true},400);
  const history=[{role:'user',content:'old filler '.repeat(200)},{role:'developer',content:'Keep protected instructions'},{type:'function_call',call_id:'call1',name:'clock',arguments:'{}'},{type:'function_call_output',call_id:'call1',output:'old output'},{role:'user',content:'Latest active request'}];
  const fitted=await count({truncate:true,model_config:{...config,context_window:60},prepared:{...prepared,body:{...prepared.body,input:history,truncation:'auto'}},window:{protected_start:4}});
  assert.deepEqual(fitted.kept_indices,[1,4]);assert.equal(fitted.prepared.body.truncation,'disabled');assert.equal(fitted.prepared.body.input[0].role,'developer');assert.equal(fitted.measurement.exceeds_window,false);
  assert.deepEqual(history.map(item=>item.role ?? item.type),['user','developer','function_call','function_call_output','user']);
  const unknown={...prepared,target:{base_url:'https://byok.test',protocol:'responses'}};
  assert.deepEqual(await count({measure:true,model_config:config,prepared:unknown}),{input_tokens:null,reservation_input_tokens:90,threshold_tokens:80,should_compact:false,exceeds_window:false});
  const legacyAnthropic={target:{base_url:'https://api.deepseek.com/anthropic/v1',protocol:'anthropic'},body:{max_tokens:10,tools:[{name:'time',input_schema:{type:'object'}}],messages:[{role:'user',content:'Time?'}]}};
  assert.equal((await count({measure:true,model_config:config,prepared:legacyAnthropic})).input_tokens,null);
  const large={...base,input:[{role:'user',content:'fixed filler 世界 '.repeat(27500)}]};
  const largeResult=await count(large);assert.equal(largeResult.input_tokens,110005);
  samples.push({name:'110k-warm',...largeResult});
  console.log(JSON.stringify({event:'tokenizer.native.benchmark',api_calls:0,samples}));
});
