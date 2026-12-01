import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import test from 'node:test';

test('native authenticated tool registry preserves bridge bytes and requires exact loaded witnesses',async()=>{
 const bundle=await build({stdin:{contents:`import * as d from './apps/worker/src/tools/discovery.ts';export default{async fetch(req){const a=await req.json();try{
 if(a.op==='compile'){const state=await d.compileDiscovery(a.tools,a.options);if(state&&a.choice)d.selectDiscoveryChoice(state,a.choice);return Response.json({state,tools:state?d.renderDiscovery(state,a.tools):a.tools})}
 if(a.op==='restore')return Response.json(d.restoreDiscoveryItem(a.state,a.item,a.choice,a.caller));
 if(a.op==='discover'){const result=await d.executeDiscovery(a.state,a.item,a.choice);return Response.json({state:a.state,...result})}
 if(a.op==='encode'){const input=await d.encodeDiscoveryInput(a.state,a.input,a.choice);return Response.json({state:a.state,input})}
 if(a.op==='render')return Response.json(d.renderDiscovery(a.state,a.tools));
 }catch(e){return Response.json({error:e.message},{status:e.status??500})}}}`,resolveDir:process.cwd(),sourcefile:'discovery-fixture.ts'},bundle:true,format:'esm',write:false,external:['cloudflare:*']});
 const mf=new Miniflare(convertV4MiniflareOptions({script:bundle.outputFiles[0].text,modules:true,compatibilityDate:'2026-10-23'}));
 try{
  async function request(body,expected=200){const r=await mf.dispatchFetch('https://fixture',{method:'POST',body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,expected,JSON.stringify(v));return v;}
  const definition={type:'function',name:'orders',description:'Find customer orders',defer_loading:true,strict:true,parameters:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}};
  const tools=[{type:'namespace',name:'crm',description:'Customer tools',tools:[definition]},{type:'tool_search'}];
  const initial=await request({op:'compile',tools});
  assert.equal(initial.tools.filter(tool=>tool.name==='__agents_tool_search').length,1);assert.equal(initial.tools.filter(tool=>tool.name==='__agents_invoke_discovered').length,1);assert.ok(!JSON.stringify(initial.tools).includes('"required":["id"]'));
  const invocation={type:'function_call',name:'__agents_invoke_discovered',call_id:'invoke',arguments:'{"tool":"crm.orders","arguments":{"id":"C1"}}',status:'completed'};
  await request({op:'restore',state:initial.state,item:invocation},400);
  const searched=await request({op:'discover',state:initial.state,item:{type:'function_call',id:'source-search',call_id:'load',name:'__agents_tool_search',arguments:'{"paths":["crm"]}',status:'completed'}});
  assert.deepEqual(await request({op:'render',state:searched.state,tools}),initial.tools);
  assert.deepEqual(searched.items.map(item=>item.type),['tool_search_call','tool_search_output']);assert.equal(searched.items[0].call_id,null);assert.equal(searched.items[1].tools[0].tools[0].name,'orders');
  const restored=await request({op:'restore',state:searched.state,item:invocation});assert.equal(restored.name,'orders');assert.equal(restored.namespace,'crm');assert.deepEqual(JSON.parse(restored.arguments),{id:'C1'});
  await request({op:'restore',state:searched.state,item:{...invocation,arguments:'{"tool":"crm.orders","arguments":{"id":42}}'}},502);
  const replay=await request({op:'discover',state:searched.state,item:{type:'function_call',id:'source-search',call_id:'load',name:'__agents_tool_search',arguments:'{"paths":["crm"]}',status:'completed'}});assert.deepEqual(replay.items,searched.items);
  await request({op:'discover',state:searched.state,item:{type:'function_call',call_id:'load',name:'__agents_tool_search',arguments:'{"query":"different"}',status:'completed'}},409);
  const missing=await request({op:'compile',tools,options:{inherited:searched.state,input:[]}});await request({op:'restore',state:missing.state,item:invocation},400);
  const inherited=await request({op:'compile',tools,options:{inherited:searched.state,input:[searched.privateOutput]}});assert.equal((await request({op:'restore',state:inherited.state,item:invocation})).namespace,'crm');
  const changed=await request({op:'compile',tools:[{...tools[0],tools:[{...definition,description:'A changed schema authority'}]},tools[1]],options:{inherited:searched.state,input:[searched.privateOutput]}});await request({op:'restore',state:changed.state,item:invocation},400);
  const clientTools=[{type:'tool_search',execution:'client',parameters:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false}}];
  const client=await request({op:'compile',tools:clientTools});await request({op:'restore',state:client.state,item:{type:'function_call',name:'__agents_tool_search',call_id:'client-search',arguments:'{}',status:'completed'}},400);
  const clientOutput={type:'tool_search_output',execution:'client',call_id:'client-search',tools:[{type:'function',name:'lookup',parameters:{type:'object'}}]};await request({op:'encode',state:client.state,input:[clientOutput]},400);
  const accepted=await request({op:'encode',state:client.state,input:[{type:'tool_search_call',execution:'client',call_id:'client-search',arguments:{query:'lookup'}},clientOutput]});assert.equal(accepted.input[1].type,'function_call_output');assert.ok(accepted.state.entries.some(entry=>entry.key.name==='lookup'));
  await request({op:'encode',state:accepted.state,input:[{...clientOutput,tools:[{type:'function',name:'lookup',parameters:{type:'object',properties:{secret:{type:'string'}}}}]}]},409);
  const restricted=await request({op:'compile',tools:[{type:'function',name:'only_program',allowed_callers:['programmatic'],parameters:{type:'object'}}]});assert.deepEqual(restricted.tools,[]);
  const restrictedCall={type:'function_call',call_id:'unauthorized',name:'only_program',arguments:'{}',status:'completed'};await request({op:'restore',state:restricted.state,item:restrictedCall},400);await request({op:'restore',state:restricted.state,item:{...restrictedCall,caller:{type:'program',caller_id:'forged'}}},400);
  assert.equal((await request({op:'restore',state:restricted.state,item:restrictedCall,caller:'programmatic'})).name,'only_program');
  const reserved=await request({op:'compile',tools:clientTools,options:{reservedNames:['time']}});await request({op:'encode',state:reserved.state,input:[{type:'additional_tools',role:'developer',tools:[{type:'function',name:'time',parameters:{type:'object'}}]}]},400);
 }finally{await mf.dispose();}
});
