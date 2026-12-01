import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('native programmatic executor retains one full-duplex source request across awaits and replays effects once', {timeout:60000}, async () => {
  const compiled=await build({stdin:{contents:`
import {executeProgram,programmaticDefinitions} from './apps/worker/src/tools/programmatic.ts';
import {ProgramMailbox} from './apps/worker/src/tools/programmatic-mailbox.ts';
let executions=0;
export class ProgramFixture {
 constructor(state,env){this.state=state;this.env=env;}
 async fetch(req){const input=await req.json();const ctx={env:this.env,state:this.state,owner:'owner',sessionId:'session',responseId:input.responseId??'response',runId:input.runId,round:input.round,agent:{tools:['time']}};
 try {
 if(input.op==='definitions')return Response.json(programmaticDefinitions(ctx,input.tools));
 const mailbox=new ProgramMailbox(this.state.storage,'owner','session');
 if(input.op==='mailbox-cancel'){await mailbox.cancel(input.responseId);return Response.json({ok:true});}
 if(input.op==='mailbox-read')return Response.json(await mailbox.read(input.responseId)??null);
 if(input.op==='mailbox-accept'){const plan=await mailbox.prepare(input.previous,input.successor,input.hash,input.outputs);if(!plan)throw new Error('missing pause');await mailbox.commit(plan);if(input.activate!==false)await mailbox.activate(input.successor);return Response.json(plan);}
 let currentResponse=ctx.responseId;
 if(input.clientMailbox)ctx.onClientCalls=async(calls,scope)=>{await mailbox.pauseBatch({programCallId:scope.programCallId,expiresAt:scope.expiresAt,runId:'warm-run',responseId:currentResponse},calls);};
 const result=await executeProgram(ctx,{name:'__agents_program',call_id:input.callId??'source-call',arguments:JSON.stringify({code:input.code})},input.tools??[{type:'programmatic_tool_calling'}],async(grant,call,args)=>{executions++;if(input.clientMailbox&&grant.target==='client'){const delivered=await mailbox.wait(currentResponse,call.call_id);currentResponse=delivered.response_id;return delivered.result;}if(grant.target==='time'){const date=new Date();return {utc:date.toISOString(),unix_ms:date.getTime()};}if(args.delay)await new Promise(resolve=>setTimeout(resolve,args.delay));return args;});
 return Response.json({...result,executions});
 }catch(e){return Response.json({error:e.message,stack:e.stack},{status:e.status??500})}
 }
}
export default {fetch(req,env){return env.TEST_PROGRAM.get(env.TEST_PROGRAM.idFromName('fixture')).fetch(req)}};`,resolveDir:process.cwd(),sourcefile:'programmatic-fixture.ts'},bundle:true,format:'esm',write:false,external:['cloudflare:*']});
  const pricing={version:'fixture',tariffs:[['dynamic_worker_creation_day',2000,1],['dynamic_worker_request',3,10],['dynamic_worker_cpu_slot_100ms',2,1]].map(([unit,microusd_numerator,quantity_denominator])=>({resource:'worker',unit,microusd_numerator,quantity_denominator,price_version:'fixture'}))};
  const mf=new Miniflare(convertV4MiniflareOptions({script:compiled.outputFiles[0].text,modules:true,compatibilityDate:'2026-10-23',workerLoaders:{PROGRAM_LOADER:{}},durableObjects:{TEST_PROGRAM:{className:'ProgramFixture',useSQLite:true}},d1Databases:['DB'],bindings:{RESOURCE_PRICING_JSON:JSON.stringify(pricing),FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000',RUN_RESOURCE_RESERVATION_MICROUSD:'20000'}}));
  try{
    const db=await mf.getD1Database('DB');
    for(const name of (await readdir('migrations')).filter(name=>name.endsWith('.sql')).sort()){
      const source=await readFile(`migrations/${name}`,'utf8');const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))'],{input:source,encoding:'utf8'});assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
    }
    await db.prepare("INSERT INTO accounts VALUES('owner','fixture','subject',0,0)").run();
    async function invoke(input){const response=await mf.dispatchFetch('https://fixture/program',{method:'POST',body:JSON.stringify(input)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;}
    const code='const a=await tools.time({});const b=await tools.time({});text({a,b});';
    const first=await invoke({code});
    assert.equal(first.executions,2);const output=first.items.find(item=>item.type==='program_output');assert.equal(output.status,'completed',output.result);
    const result=JSON.parse(output.result);assert.equal(typeof result.a.utc,'string');assert.ok(result.b.unix_ms>=result.a.unix_ms);
    const program=first.items.find(item=>item.type==='program');assert.ok(program.fingerprint);
    for(const item of first.items.filter(item=>['function_call','function_call_output'].includes(item.type)))assert.deepEqual(item.caller,{type:'program',caller_id:program.call_id});
    assert.equal(first.items.filter(item=>item.type==='function_call').length,2);
    const replay=await invoke({code});assert.equal(replay.executions,2);assert.deepEqual(replay.items,first.items);
    const charges=await db.prepare("SELECT unit,CAST(quantity AS TEXT) quantity,CAST(amount_microusd AS TEXT) amount FROM usage_ledger WHERE unit LIKE 'dynamic_worker_%' ORDER BY unit").all();assert.deepEqual(charges.results,[{unit:'dynamic_worker_cpu_slot_100ms',quantity:'1',amount:'2'},{unit:'dynamic_worker_creation_day',quantity:'1',amount:'2000'},{unit:'dynamic_worker_request',quantity:'1',amount:'1'}]);
    const invalid=await invoke({code:'await tools.time({forbidden:true});text("not reached");',callId:'invalid-call',responseId:'invalid-response'});const failed=invalid.items.find(item=>item.type==='program_output');assert.equal(failed.status,'incomplete');assert.match(failed.result,/programmatic_argument_schema_violation/);assert.equal(invalid.executions,2);
    const concurrent=await invoke({code:'const winner=await Promise.race([tools.client({tag:"slow",delay:20}),tools.client({tag:"fast",delay:1})]);text(winner.tag);',callId:'race-call',responseId:'race-response',tools:[{type:'programmatic_tool_calling'},{type:'function',name:'client',allowed_callers:['programmatic'],strict:true,parameters:{type:'object',properties:{tag:{type:'string'},delay:{type:'integer'}},required:['tag','delay'],additionalProperties:false}}]});assert.equal(concurrent.items.find(item=>item.type==='program_output').result,'fast');
    const clientTools=[{type:'programmatic_tool_calling'},{type:'function',name:'client',allowed_callers:['programmatic'],strict:true,parameters:{type:'object',properties:{nonce:{type:'number'}},required:['nonce'],additionalProperties:false},output_schema:{type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false}},{type:'custom',name:'decorate',allowed_callers:['programmatic'],format:{type:'text'}}];
    const warm=invoke({code:'const nonce=Math.random();const first=await tools.client({nonce});const second=await tools.decorate("value="+first.value);text({nonce,first,second});',clientMailbox:true,callId:'warm-source',responseId:'warm-parent',tools:clientTools});
    async function paused(responseId){for(let attempt=0;attempt<100;attempt++){const pause=await invoke({op:'mailbox-read',responseId});if(pause?.calls?.length)return pause;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('expected durable live client pause');}
    const firstPause=await paused('warm-parent'),firstCall=firstPause.calls[0].item,nonce=JSON.parse(firstCall.arguments).nonce;
    let response=await mf.dispatchFetch('https://fixture/program',{method:'POST',body:JSON.stringify({op:'mailbox-accept',previous:'warm-parent',successor:'warm-middle',hash:'warm-request-1',outputs:[{type:'function_call_output',call_id:firstCall.call_id,caller:{type:'program',caller_id:'forged'},output:'{"value":7}'}]})});assert.equal(response.status,400);
    response=await mf.dispatchFetch('https://fixture/program',{method:'POST',body:JSON.stringify({op:'mailbox-accept',previous:'warm-parent',successor:'warm-middle',hash:'warm-request-1',outputs:[{type:'function_call_output',call_id:firstCall.call_id,caller:firstCall.caller,output:'{"value":"wrong"}'}]})});assert.equal(response.status,400);
    const accepted={op:'mailbox-accept',previous:'warm-parent',successor:'warm-middle',hash:'warm-request-1',outputs:[{type:'function_call_output',call_id:firstCall.call_id,caller:firstCall.caller,output:'{"value":7}'}]};
    await invoke(accepted);await invoke(accepted);
    const secondPause=await paused('warm-middle'),secondCall=secondPause.calls[0].item;assert.equal(secondCall.input,'value=7');assert.deepEqual(secondCall.caller,firstCall.caller);
    await invoke({op:'mailbox-accept',previous:'warm-middle',successor:'warm-final',hash:'warm-request-2',outputs:[{type:'custom_tool_call_output',call_id:secondCall.call_id,caller:secondCall.caller,output:'decorated'}]});
    const warmResult=await warm;assert.deepEqual(JSON.parse(warmResult.output),{nonce,first:{value:7},second:'decorated'});
    const warmCharges=await db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE unit='dynamic_worker_request'").first();assert.equal(warmCharges.n,4,'two warm handoffs retain exactly one additional native source request');
    const partial=invoke({code:'text(await Promise.all([tools.client({nonce:1}),tools.client({nonce:2})]));',clientMailbox:true,callId:'partial-source',responseId:'partial-parent',tools:clientTools});
    const partialPause=await paused('partial-parent');assert.equal(partialPause.calls.length,2);
    const firstPartial=partialPause.calls[0].item,secondPartial=partialPause.calls[1].item;
    const acceptedPartial=await invoke({op:'mailbox-accept',previous:'partial-parent',successor:'partial-middle',hash:'partial-request-1',outputs:[{type:'function_call_output',call_id:firstPartial.call_id,caller:firstPartial.caller,output:'{"value":7}'}]});assert.equal(acceptedPartial.remaining.length,1);
    await invoke({op:'mailbox-accept',previous:'partial-middle',successor:'partial-final',hash:'partial-request-2',outputs:[{type:'function_call_output',call_id:secondPartial.call_id,caller:secondPartial.caller,output:'{"value":8}'}]});
    assert.deepEqual(JSON.parse((await partial).output),[{value:7},{value:8}]);
    const cancelled=invoke({code:'text(await tools.client({nonce:3}));',clientMailbox:true,callId:'cancelled-source',responseId:'cancelled-parent',tools:clientTools});await paused('cancelled-parent');await invoke({op:'mailbox-cancel',responseId:'cancelled-parent'});const cancelledResult=await cancelled;assert.equal(cancelledResult.items.find(item=>item.type==='program_output').status,'incomplete');assert.match(cancelledResult.output,/program_not_active/);
    const forbidden=await invoke({code:'let networkDenied=false;try{await fetch("https://not-allowed.example.com/");}catch{networkDenied=true;}text({network:typeof fetch,networkDenied,node:typeof process,console:typeof console,crypto:typeof crypto,secret:typeof env});',callId:'isolation',responseId:'isolation-response'});assert.deepEqual(JSON.parse(forbidden.output),{network:'function',networkDenied:true,node:'undefined',console:'undefined',crypto:'undefined',secret:'undefined'});
    const identityBase={code:'text(await tools.time({}));',callId:'provider-reuses-id',responseId:'reused-response',runId:'reused-run'};
    const round0=await invoke({...identityBase,round:0}),round1=await invoke({...identityBase,round:1});assert.equal(round1.executions,round0.executions+1);assert.notEqual(round0.items.find(item=>item.type==='program').call_id,round1.items.find(item=>item.type==='program').call_id);
    const replayRound1=await invoke({...identityBase,round:1});assert.equal(replayRound1.executions,round1.executions);assert.deepEqual(replayRound1.items,round1.items);

  }finally{await mf.dispose();}
});
