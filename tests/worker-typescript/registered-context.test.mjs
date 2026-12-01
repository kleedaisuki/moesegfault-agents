import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import test from 'node:test';

test('dynamic registered context appends exact catalog transitions while preserving immutable model prefix',async()=>{
 const bundle=await build({stdin:{contents:`import * as d from './apps/worker/src/tools/registered-context.ts';export default{async fetch(r){const a=await r.json();try{
 if(a.op==='plan')return Response.json(await d.planDynamicContext(a.pinned,a.configuration,a.history??[],a.input??[],a.options??{}));
 if(a.op==='tools')return Response.json(d.renderRegisteredTools(a.tools??[],a.registered??[]));
 if(a.op==='correction')return Response.json(await d.registeredCorrection(a.configuration,a.name,a.arguments,a.observed)??null);
 if(a.op==='restore')return Response.json(d.restoreRegisteredItem(a.item,a.completed)??null);
 }catch(e){return Response.json({error:e.message},{status:e.status??500})}}}`,resolveDir:process.cwd(),sourcefile:'registered-context-fixture.ts'},bundle:true,format:'esm',write:false,external:['cloudflare:*']});
 const mf=new Miniflare(convertV4MiniflareOptions({script:bundle.outputFiles[0].text,modules:true,compatibilityDate:'2026-10-23'}));
 try{
  async function request(input,status=200){const r=await mf.dispatchFetch('https://fixture',{method:'POST',body:JSON.stringify(input)});const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value;}
  const pinned={agent_revision:1,instructions:'PINNED-PROVENANCE',tools:[],skills:[],workspace:true};
  const time={name:'time',description:'Get time',version:'v1',execution:'harness',parameters:{type:'object',properties:{},additionalProperties:false}};
  const empty={agent_revision:2,instructions:'CURRENT-INSTRUCTIONS',tools:[],unavailable_tools:[]};
  const legacy=[{role:'system',content:'OLD-PREFIX-PROVENANCE'},{type:'function_call',call_id:'legacy-call',name:'time',arguments:'{}',status:'completed'},{type:'function_call_output',call_id:'legacy-call',output:'{"unix_ms":7}'}];
  const first=await request({op:'plan',pinned,configuration:empty,history:legacy,input:[{role:'user',content:'FIRST'}],options:{adoptPlatformPrefix:true,toolChoice:'auto'}});
  assert.ok(first.input[0].content[0].text.includes('__agents_call_tool'));assert.ok(!first.input[0].content[0].text.includes('PINNED-PROVENANCE'));assert.deepEqual(first.input.slice(1,3),legacy.slice(1));assert.ok(first.input.some(item=>JSON.stringify(item).includes('<agents_tool_catalog>')));
  const live={agent_revision:3,instructions:'NEW-INSTRUCTIONS',tools:[time],unavailable_tools:[]};
  const previous=[...first.input,{type:'message',role:'assistant',content:[{type:'output_text',text:'ANSWER'}]}];
  const second=await request({op:'plan',pinned,configuration:live,history:previous,input:[{role:'user',content:'SECOND'}],options:{configurationHistory:first.configurationHistory,runtimeHistory:first.runtimeHistory,toolChoice:'auto'}});
  assert.deepEqual(second.input.slice(0,previous.length),previous);assert.notEqual(second.catalogRevision,first.catalogRevision);
  assert.deepEqual(second.input[previous.length],{role:'user',content:'SECOND'});
  assert.ok(second.input.slice(previous.length+1).some(item=>JSON.stringify(item).includes('NEW-INSTRUCTIONS')));
  const changedOnly={...live,agent_revision:4,instructions:'FINAL-INSTRUCTIONS'};
  const third=await request({op:'plan',pinned,configuration:changedOnly,history:second.input,input:[{role:'user',content:'THIRD'}],options:{configurationHistory:second.configurationHistory,runtimeHistory:second.runtimeHistory,toolChoice:'auto'}});
  assert.equal(third.catalogRevision,second.catalogRevision);assert.deepEqual(third.added.map(value=>value.kind),['instructions']);assert.deepEqual(third.input.slice(0,second.input.length),second.input);
  assert.deepEqual(third.input[second.input.length],{role:'user',content:'THIRD'});
  assert.deepEqual(await request({op:'tools',registered:[time],tools:[{type:'function',name:'time',parameters:time.parameters}]}),await request({op:'tools',registered:[],tools:[]}));
  const current=await request({op:'correction',configuration:changedOnly,name:'time',arguments:'{}',observed:third.catalogRevision});assert.equal(current,null);
  assert.equal((await request({op:'correction',configuration:changedOnly,name:'time',arguments:'{}',observed:first.catalogRevision})).error.code,'tool_catalog_changed');
  assert.equal((await request({op:'correction',configuration:empty,name:'time',arguments:'{}',observed:first.catalogRevision})).error.code,'tool_revoked');
  assert.equal((await request({op:'correction',configuration:changedOnly,name:'time',arguments:'{"extra":true}',observed:third.catalogRevision})).error.code,'invalid_tool_arguments');
  const raw={type:'function_call',id:'source',call_id:'effect',name:'__agents_call_tool',arguments:'{"name":"time","arguments":{}}',status:'completed'};const restored=await request({op:'restore',item:raw,completed:true});assert.equal(restored.name,'time');assert.equal(restored.call_id,'effect');assert.equal(restored.arguments,'{}');
  assert.equal(await request({op:'restore',item:{...raw,arguments:'{"name":"time","arguments":',status:'incomplete'},completed:false}),null);
  await request({op:'restore',item:{...raw,arguments:'not-json'},completed:true},502);
 }finally{await mf.dispose();}
});
