import assert from 'node:assert/strict';
import {mkdir,mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('native Chat relay hashes UTF8 prefixes, preserves terminals and fences observation retries',async t=>{
 await mkdir('.temp',{recursive:true});
 const directory=await mkdtemp(path.resolve('.temp/chat-relay-')),entry=path.join(directory,'worker.js');
 await build({stdin:{resolveDir:path.resolve('.'),contents:`
import{relayChat,ChatRecoveryBudget}from'./apps/worker/src/chat-relay.ts';
const run='run_'+'a'.repeat(32),model='agent_test',enc=new TextEncoder();
const terminal={id:run,model,object:'chat.completion.chunk',created:123,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}};
function frame(v){return 'data: '+JSON.stringify(v)+'\\n\\n'}
function delta(text){return {...terminal,usage:undefined,choices:[{index:0,delta:{content:text},finish_reason:null}]}}
export default{async fetch(req){const input=await req.json(),mode=input.mode;
 if(mode==='budget'){const reads=new ChatRecoveryBudget();for(let i=0;i<32;i++)reads.begin();let cap,time;try{reads.begin()}catch(e){cap=e.message}const b=new ChatRecoveryBudget();b.spend(119999);try{b.spend(1)}catch(e){time=e.message}return Response.json({cap,time,delay:reads.reads})}
 let calls=0,cancelled=0,signalSeen=false;
 const abort=new AbortController();
 const saved={run_id:run,status:'completed',text:mode==='mismatch'?'wrong':'雪🐾\\uFEFFsuffix',terminal};
 let source=mode==='normal'||mode==='terminal'?frame(delta('雪🐾'))+frame(terminal):mode==='earlydone'?'data: [DONE]\\n\\n':frame(delta('雪🐾'));
 if(mode==='normal')source+='data: [DONE]\\n\\n';
 if(mode==='failed'){saved.status='failed';saved.terminal={error:{code:'original_failure',message:'actual terminal'}}}
 const response=relayChat(new Response(source,{headers:{'Content-Type':'text/event-stream','X-Agents-Run':mode==='invalid'?'bad':run}}),{model,signal:abort.signal,sessionId:'session_test',read:async(id,signal)=>{
 calls++;signalSeen=id===run&&signal instanceof AbortSignal;
 if(mode==='overload')return new Response('',{status:429});
 if(mode==='overloadthrow')throw Object.assign(new Error('busy'),{overloaded:true});
 if(mode==='retry'&&calls===1)return new Response('',{status:503});
 if(mode==='abort'){return new Response(new ReadableStream({start(){setTimeout(()=>abort.abort(),20)},cancel(){cancelled++}}),{headers:{'Content-Type':'text/event-stream','x-agents-internal-observer':'chat'}})}
 if(mode==='bomjson')return new Response('\\uFEFF'+JSON.stringify(saved),{headers:{'Content-Type':'application/json'}});
 if(mode==='subscription'||mode==='retry'||mode==='invalidsubscription'){
 let wire='event: agents.json\\ndata: '+JSON.stringify({status:200,body:saved})+'\\n\\n';
 if(mode==='invalidsubscription')wire+='event: unexpected\\ndata: bad\\n\\n';
 return new Response(wire,{headers:{'Content-Type':'text/event-stream','x-agents-internal-observer':'chat'}})
 }
 return Response.json(saved);
 }});
 return Response.json({wire:await response.text(),status:response.status,calls,cancelled,signalSeen});
}}
`},outfile:entry,bundle:true,platform:'browser',format:'esm',external:['cloudflare:workers']});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:entry}],modulesRoot:directory,compatibilityDate:'2026-10-23'}));
 t.after(()=>mf.dispose());
 async function invoke(mode){const response=await mf.dispatchFetch('https://relay.test/',{method:'POST',body:JSON.stringify({mode})});assert.equal(response.status,200);return response.json()}
 function items(wire){return wire.split('\n\n').filter(x=>x.startsWith('data: ')).map(x=>x.slice(6)).filter(x=>x!=='[DONE]').map(JSON.parse)}
 for(const mode of ['normal','terminal']){const value=await invoke(mode);assert.equal(value.calls,0);assert.equal(value.wire.match(/\[DONE\]/g).length,1);assert.equal(items(value.wire).at(-1).usage.total_tokens,5)}
 for(const mode of ['receipt','subscription','retry','earlydone']){const value=await invoke(mode);assert.equal(value.calls,mode==='retry'?2:1);assert.equal(value.signalSeen,true);const chunks=items(value.wire);assert.equal(chunks.map(x=>x.choices?.[0]?.delta.content??'').join(''),'雪🐾\uFEFFsuffix');assert.equal(chunks.at(-1).usage.total_tokens,5);assert.ok(value.wire.endsWith('data: [DONE]\n\n'))}
 for(const [mode,code]of [['mismatch','mismatch'],['overload','overloaded'],['overloadthrow','overloaded'],['invalidsubscription','unavailable'],['bomjson','unavailable']]){const value=await invoke(mode);assert.equal(value.calls,1);assert.equal(items(value.wire).at(-1).error.code,'chat_observation_'+code)}
 const failed=await invoke('failed');assert.deepEqual(items(failed.wire).at(-1),{error:{code:'original_failure',message:'actual terminal'}});
 const invalid=await invoke('invalid');assert.equal(invalid.status,503);assert.equal(invalid.calls,0);
 const aborted=await invoke('abort');assert.equal(aborted.calls,1);assert.equal(aborted.cancelled,1);assert.ok(!aborted.wire.includes('chat_observation_cancelled'));assert.ok(!aborted.wire.includes('[DONE]'));
 assert.deepEqual(await invoke('budget'),{cap:'chat_observation_timeout',time:'chat_observation_timeout',delay:32});
});
