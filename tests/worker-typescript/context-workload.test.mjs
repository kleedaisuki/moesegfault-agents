import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import OpenAI from 'openai';
import {createContextFixture} from './context-fixture.mjs';
import {createBrowserPrincipal} from '../worker/browser-principal.mjs';

const text=item=>typeof item.content==='string'?item.content:(item.content??[]).map(part=>part.text??'').join('');
const catalogs=body=>body.input.filter(item=>text(item).startsWith('<agents_tool_catalog>\n')).map(item=>JSON.parse(text(item).slice('<agents_tool_catalog>\n'.length,-'\n</agents_tool_catalog>'.length)));
const answer=index=>({type:'message',id:`context-answer-${index}`,role:'assistant',status:'completed',content:[{type:'output_text',text:`CONTEXT-ANSWER-${index}`,annotations:[],logprobs:[]}]});

test('full native Session context workload: count/create parity,110K cache prefix,catalog revision,protected automatic compaction and cold replay',{timeout:120000},async t=>{
 // Reuses the original native semantic provider/SDK journey, dynamic-context catalog
 // invariants, prompt-cache prefix checks and DeepSeek purpose-specific compactor.
 const context=await createContextFixture(t);
 await t.test('110K public workload with exact local admission and history-only summary',async()=>{
  const principal=await createBrowserPrincipal({...context,owner:'context-large-owner'});
  const state=context.providers.register('large-context',Array.from({length:3},(_,index)=>({output:[answer(index)],usage:{input_tokens:100,output_tokens:1,total_tokens:101,input_tokens_details:{cached_tokens:0,cache_write_tokens:0},output_tokens_details:{reasoning_tokens:0}}})),{baseUrl:'https://api.deepseek.com',model:'deepseek-flash'});
  const agent=await context.request('POST','/v1/agents',{name:'110K native context',model:context.model,instructions:'ORIGINAL-POLICY',tools:['time'],workspace:false,compaction_percent:90},201,principal.apiKey);
  const sdk=new OpenAI({apiKey:principal.apiKey,baseURL:'https://agents.test/v1',maxRetries:0,timeout:60000,fetch:(input,init)=>context.mf.dispatchFetch(input,init)});
  const firstBody={model:agent.id,input:[{role:'user',content:'HISTORICAL-110K'+ ' hello'.repeat(110000)}],tool_choice:'auto',max_output_tokens:64};
  const before=await context.db.prepare('SELECT COUNT(*) n FROM sessions WHERE account_id=?').bind(principal.owner).first('n');
  const {max_output_tokens:_firstBudget,...countableFirst}=firstBody;
  const measured=await sdk.responses.inputTokens.count(countableFirst);
  assert.ok(measured.input_tokens>=110000&&measured.input_tokens<117000,JSON.stringify(measured));
  assert.equal(state.calls,0);assert.equal(context.compactions.length,0);assert.equal(await context.db.prepare('SELECT COUNT(*) n FROM sessions WHERE account_id=?').bind(principal.owner).first('n'),before);
  const firstRaw=await sdk.responses.create(firstBody,{headers:{'Idempotency-Key':'large-first'}}).asResponse(),sessionId=firstRaw.headers.get('x-agents-session'),first=await firstRaw.json();
  if(state.failure)throw state.failure;assert.equal(first.status,'completed',JSON.stringify(first));assert.equal(state.calls,1);assert.equal(context.compactions.length,0,'An active110K input fits the window and cannot summarize itself');
  const snapshot=await context.request('GET',`/v1/sessions/${sessionId}`,undefined,200,principal.apiKey);
  const firstHold=JSON.parse(await context.db.prepare('SELECT request_hash FROM usage_reservations WHERE account_id=? AND idempotency_key=?').bind(principal.owner,`completion:${first.id}:round:0`).first('request_hash'));
  assert.equal(firstHold.input_upper_bound,measured.input_tokens,'Public count and actual funded Session admission measure the same rendered native request');
  assert.equal(snapshot.context_tokens,101,'Postcompletion accounting retains actual reported prompt+output usage');
  assert.deepEqual(catalogs(state.requests[0]).at(-1).tools.map(tool=>tool.name),['time']);
  await context.request('PATCH',`/v1/agents/${agent.id}`,{instructions:'UPDATED-POLICY',tools:[]},200,principal.apiKey);
  const secondBody={model:agent.id,previous_response_id:first.id,input:'CATALOG-REPLACEMENT-TURN',tool_choice:'auto',max_output_tokens:64};
  const beforePreview=await context.request('GET',`/v1/sessions/${sessionId}`,undefined,200,principal.apiKey);
  const {max_output_tokens:_secondBudget,...countableSecond}=secondBody;
  const secondMeasurement=await sdk.responses.inputTokens.count(countableSecond);
  const afterPreview=await context.request('GET',`/v1/sessions/${sessionId}`,undefined,200,principal.apiKey);
  assert.deepEqual(afterPreview,beforePreview,'Public continuation preview cannot mutate Session state or append the catalog');
  assert.equal(state.calls,1);
  const second=await sdk.responses.create(secondBody,{headers:{'Idempotency-Key':'large-second'}});
  assert.equal(second.status,'completed',JSON.stringify(second));assert.equal(context.compactions.length,0);
  const secondHold=JSON.parse(await context.db.prepare('SELECT request_hash FROM usage_reservations WHERE account_id=? AND idempotency_key=?').bind(principal.owner,`completion:${second.id}:round:0`).first('request_hash'));assert.equal(secondHold.input_upper_bound,secondMeasurement.input_tokens,'Continuation count and funded generated dynamic catalog share the exact rendered body');
  assert.deepEqual(state.requests[1].input.slice(0,state.requests[0].input.length),state.requests[0].input,'Catalog replacement appends after the110K immutable prepared prefix');
  assert.deepEqual(state.requests[1].tools,state.requests[0].tools);assert.deepEqual(catalogs(state.requests[1]).at(-1).tools,[]);
  const active=[{type:'message',role:'developer',content:[{type:'input_text',text:'ACTIVE-DEVELOPER-MUST-SURVIVE'}]},{type:'message',role:'user',content:[{type:'input_text',text:'ACTIVE-EXACT-REQUEST'},{type:'input_text',text:' tail'.repeat(10000)}]}];
  const thirdBody={model:agent.id,previous_response_id:second.id,input:active,instructions:'ACTIVE-RESPONSE-POLICY',max_output_tokens:64};
  const third=await sdk.responses.create(thirdBody,{headers:{'Idempotency-Key':'large-third'}});
  assert.equal(third.status,'completed',JSON.stringify(third));assert.equal(context.compactions.length,1);assert.equal(state.calls,3);
  const compactHold=await context.db.prepare('SELECT session_id,state FROM usage_reservations WHERE account_id=? AND idempotency_key=?').bind(principal.owner,`completion:${third.id}:compact:0`).first();assert.deepEqual(compactHold,{session_id:sessionId,state:'settled'},'Automatic summary settles as a child model operation under the parent Session');
  assert.equal(await context.db.prepare("SELECT COUNT(*) n FROM usage_reservations WHERE account_id=? AND idempotency_key LIKE 'run:%'").bind(principal.owner).first('n'),3,'Automatic summary cannot consume a fourth independent user-run concurrency slot');
  const summary=context.compactions[0],source=JSON.stringify(summary.messages),generation=state.requests[2];
  assert.ok(source.includes('HISTORICAL-110K'));assert.ok(!source.includes('ACTIVE-EXACT-REQUEST'));assert.ok(!source.includes('ACTIVE-DEVELOPER-MUST-SURVIVE'),'Summary owns history, never the protected active suffix');
  assert.ok(JSON.stringify(generation).includes('CONTEXT-HISTORICAL-SUMMARY'));assert.ok(!JSON.stringify(generation).includes('HISTORICAL-110K'));
  for(const item of active){assert.deepEqual(generation.input.find(value=>value.role===item.role&&text(value).includes(item.role==='user'?'ACTIVE-EXACT-REQUEST':'ACTIVE-DEVELOPER')),item);}
  assert.deepEqual(catalogs(generation).at(-1).tools,[]);assert.ok(JSON.stringify(generation).includes('UPDATED-POLICY'));assert.ok(JSON.stringify(generation).includes('ACTIVE-RESPONSE-POLICY'));
  assert.deepEqual(await(await sdk.responses.retrieve(first.id).asResponse()).json(),first,'Later compaction cannot rewrite historical Responses');
  await context.restart();
  const replay=await sdk.responses.create(thirdBody,{headers:{'Idempotency-Key':'large-third'}});assert.deepEqual(replay,third);assert.equal(state.calls,3);assert.equal(context.compactions.length,1);
  assert.deepEqual(await sdk.responses.retrieve(third.id),third);
  const receipt={fixture:'actual-native-typescript-worker',bundle_sha256:createHash('sha256').update(await readFile(process.env.TYPESCRIPT_WORKER_BUNDLE??'.temp/worker-typescript/bundle/index.js')).digest('hex'),input_tokens:measured.input_tokens,continuation_input_tokens:secondMeasurement.input_tokens,provider_generations:state.calls,summaries:context.compactions.length,external_calls:0,prepared_count_equals_generation:true,append_only_catalog:true,protected_active:true,cold_replay:true};
  await mkdir('.temp/worker-typescript',{recursive:true});await writeFile('.temp/worker-typescript/context-workload.json',JSON.stringify(receipt,null,2)+'\n');t.diagnostic(JSON.stringify(receipt));
 });
});
