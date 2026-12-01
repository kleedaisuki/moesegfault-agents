import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('legacy active run keeps dispatch fences and settles known original receipt without another provider call', { timeout: 30000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/legacy-session-journey-'));
  const entry = path.join(directory, 'fixture.ts'), bundle = path.join(directory, 'fixture.mjs');
  await writeFile(entry, `import { isLegacyRun,migrateLegacyRun,settleLegacyKnownCompletion,legacyRunFence,adoptLegacyKnownCompletion,adoptLegacyTerminal } from ${JSON.stringify(path.join(root,'apps/worker/src/legacy-session.ts'))};
import { readJson,json,errorResponse } from ${JSON.stringify(path.join(root,'apps/worker/src/util.ts'))};
import { nativeItemHandle,readNativeItem,openNativeItem,createNativeItemContext } from ${JSON.stringify(path.join(root,'apps/worker/src/native-item-handles.ts'))};
export class Adoption { constructor(state,env){this.state=state;this.env=env;} async fetch(req){try{if(new URL(req.url).pathname==='/native-item'){const a=await readJson(req),reference=await nativeItemHandle(this.state.storage,a.id),context=await createNativeItemContext(a.record.owner_id,a.record.agent_id,a.record.pinned,{protocol:'responses',base_url:'https://openrouter.ai/api/v1'});return json({reference,opened:await openNativeItem(this.env.DATA_ENCRYPTION_KEY,context,a.id,a.token),item:await readNativeItem(this.state.storage,a.record,reference)});}const fn=new URL(req.url).pathname==='/terminal'?adoptLegacyTerminal:adoptLegacyKnownCompletion;return json(await fn(this.env,this.state.storage,await readJson(req),response=>({id:response.id,object:'response',status:response.status,output:response.output,usage:response.usage})));}catch(error){return errorResponse(error);}}}
export default { async fetch(req,env) { try { if(['/adopt','/terminal','/native-item'].includes(new URL(req.url).pathname))return env.ADOPTIONS.get(env.ADOPTIONS.idFromName('legacy')).fetch(req); const run=await readJson(req); const migration=await migrateLegacyRun(env,'owner','session',run); if(new URL(req.url).pathname==='/settle')await settleLegacyKnownCompletion(env,migration); return json({legacy:isLegacyRun(run),migration,fence:legacyRunFence(migration),native:isLegacyRun({id:'new',response_id:'resp_new'})}); } catch(error) {return errorResponse(error);} } };`);
  const fixtureAssets = staticWorkerAssets();
  await build({entryPoints:[entry],outfile:bundle,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],loader:{'.gz':'binary'},plugins: [fixtureAssets.plugin]});
  const wasm = await fixtureAssets.modules(directory);
  const mf = new Miniflare(convertV4MiniflareOptions({modulesRoot:directory,modules:[{type:'ESModule',path:bundle},...wasm],compatibilityDate:'2026-10-23',d1Databases:['DB'],durableObjects:{ADOPTIONS:{className:'Adoption',useSQLite:true}},bindings:{DATA_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64url'),OPENROUTER_API_KEY:'local-native-projection-only',RESOURCE_PRICING_JSON:'{"version":"legacy","tariffs":[{"resource":"worker","unit":"wall_ms","microusd_numerator":1,"quantity_denominator":1,"price_version":"legacy"}]}'},outboundService(){throw Error('Legacy migration must not dispatch an upstream operation');}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const sql=(await Promise.all((await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort().map(name=>readFile(path.join(root,'migrations',name),'utf8')))).join('\n');
  const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str=""; out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s): out.append(s); s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:sql,encoding:'utf8'});
  assert.equal(parsed.status,0,parsed.stderr);
  for(let start=0,statements=JSON.parse(parsed.stdout);start<statements.length;start+=50)await db.batch(statements.slice(start,start+50).map(statement=>db.prepare(statement)));
  const model={provider:'openrouter',model:'legacy-model',context_window:1000,max_output_tokens:100};
  const event='response:resp_legacy:round:0',completionId=`completion_${createHash('sha256').update(JSON.stringify(['owner','run_legacy',event])).digest('hex')}`;
  const receipt={model,input_upper_bound:100,price:{input_microusd_per_million:300000,cached_input_microusd_per_million:6000,output_microusd_per_million:1200000,revision:'old-price'}};
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('owner','https://identity.test','owner',0,0)"),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent','owner','legacy','{}',0,0)"),
    db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at) VALUES('session','owner','agent','legacy-do','active','{}','hash',0,0)"),
    db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES('resp_legacy','owner','session','agent','original-request-hash',0)"),
    db.prepare("INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES('owner',100000,0)"),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('run_legacy','owner','session','run:run_legacy','run-request',20000,'reserved',0,0)"),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner','session',?,?,150,'reserved',0,0)").bind(completionId,`completion:run_legacy:${event}`,JSON.stringify(receipt)),
  ]);
  const base={id:'run_legacy',round:4,admitted:true,total:{prompt_tokens:0,completion_tokens:0,total_tokens:0,cached_tokens:0,reported:false},pending_completion:null,started_at_ms:0,provider_in_flight:true,compaction_in_flight:false,response:{id:'resp_legacy',model_round_base:4,request:{model:'agent',input:'Original input'},output:{items:[]},bound_tools:{}}};
  async function request(endpoint,run){const response=await mf.dispatchFetch(`https://fixture${endpoint}`,{method:'POST',body:JSON.stringify(run)});assert.equal(response.status,200,await response.clone().text());return response.json();}
  const unknown=await request('/inspect',base);
  assert.equal(unknown.legacy,true);assert.equal(unknown.native,false);assert.equal(unknown.migration.outcome,'unknown_completion');assert.equal(unknown.fence.dispatch_replay_allowed,false);assert.deepEqual(unknown.migration.original,base);
  const known={...base,provider_in_flight:false,pending_completion:{id:'upstream-id',model:'legacy-model',message:{role:'assistant',content:'Paid completion already known 雪'},finish_reason:'stop',usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15,cached_tokens:0,reasoning_tokens:0,cache_write_tokens:0,reported:true,cost:0.00001,provider_request_id:'original-provider-request'}}};
  const first=await request('/inspect',known),again=await request('/inspect',known);
  assert.equal(first.migration.canResumeCompletion,true);assert.equal(first.migration.reservation.completionId,completionId);assert.equal(first.migration.reservation.completionEvent,event);assert.equal(first.migration.completion.output[0].id,again.migration.completion.output[0].id);
  await request('/settle',known);await request('/settle',known);
  assert.deepEqual(await db.prepare('SELECT reservation_id,event_key,amount_microusd,provider_request_id FROM usage_ledger').first(),{reservation_id:completionId,event_key:event,amount_microusd:10,provider_request_id:'original-provider-request'});
  assert.equal(await db.prepare("SELECT state FROM usage_reservations WHERE id='run_legacy'").first('state'),'reserved','Unknown resource observations retain their original independently funded hold');
  const oldMessage={id:'msg_retained',type:'message',role:'assistant',status:'in_progress',content:[{type:'output_text',text:'Paid ',annotations:[]}]};
  const adoptionRun={...known,response:{...known.response,stream_item:'msg_retained',created_at:10,next_sequence:4,reserved_sequence_end:65554,usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},output:{items:[oldMessage]},events:[{type:'response.output_item.added',sequence_number:0,output_index:0,item:oldMessage},{type:'response.content_part.added',sequence_number:1,item_id:'msg_retained',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},{type:'response.output_text.delta',sequence_number:2,item_id:'msg_retained',output_index:0,content_index:0,delta:'Paid '}]}};
  const originalData={record:{id:'session',owner_id:'owner',agent_id:'agent',pinned:{model}},messages:[{role:'user',content:'Original input'}],run:adoptionRun};
  const adopted=await request('/adopt',originalData),replayed=await request('/adopt',originalData);
  assert.equal(adopted.model_settled,true);assert.equal(adopted.resource_hold_retained,true);assert.deepEqual(adopted.original_run,adoptionRun);assert.deepEqual(adopted,replayed);
  assert.equal(adopted.input_tokens,15);assert.equal(adopted.measured_messages,2,'Adoption preserves the original completion-acceptance context counters');
  assert.equal(adopted.response.status,'completed');assert.equal(adopted.response.output.length,1);assert.equal(adopted.response.output[0].id,'msg_retained');assert.equal(adopted.response.output[0].content[0].text,'Paid completion already known 雪');
  const tail=adopted.response.events.slice(3);assert.equal(tail[0].sequence_number,65554);assert.equal(tail.filter(event=>event.type==='response.output_text.delta').map(event=>event.delta).join(''),'completion already known 雪');assert.equal(tail.at(-1).type,'response.completed');
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM usage_ledger').first()).count,1,'Native adoption reuses the original financial receipt');
  assert.ok(await db.prepare("SELECT execution_finished_at FROM usage_reservations WHERE id='run_legacy'").first('execution_finished_at'));
  const compact=await request('/inspect',{...known,compaction_in_flight:true});assert.equal(compact.migration.canResumeCompletion,false);assert.equal(compact.migration.outcome,'unknown_compaction');
  for(const responseState of [{cancel_requested:true},{incomplete_reason:'max_tool_calls'},{deleted:true},{conversation:{id:'conv',lease:'old-authority'}}]){
    const fenced=await request('/inspect',{...known,response:{...known.response,...responseState}});assert.equal(fenced.migration.canResumeCompletion,false,JSON.stringify(responseState));
  }
  const nativeCall=await request('/inspect',{...known,pending_completion:{...known.pending_completion,native:{output:[{type:'custom_tool_call',id:'original-call',call_id:'custom',name:'run',input:'effect'}]}}});
  assert.equal(nativeCall.migration.canResumeCompletion,false,'A native call omitted by the old portable message cannot be adopted as a terminal text completion');
  const pending=await mf.dispatchFetch('https://fixture/adopt',{method:'POST',body:JSON.stringify({...originalData,pending:[{role:'user',content:'A queued correction remains authoritative'}]})});
  assert.equal(pending.status,200);assert.equal(await pending.json(),null,'Queued original input prevents a terminal-only adoption');
  await db.batch([
    db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES('resp_terminal','owner','session','agent','original-terminal-hash',0)"),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('run_terminal','owner','session','run:run_terminal','original-terminal',20000,'reserved',0,0)"),
  ]);
  const terminalMessage={id:'msg_terminal',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Original paid terminal result',annotations:[]}]};
  const terminalPublic={id:'resp_terminal',object:'response',status:'completed',completed_at:null,output:[terminalMessage],metadata:{retained:'original public terminal'},usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
  const terminalRun={...base,id:'run_terminal',provider_in_flight:false,total:{prompt_tokens:10,completion_tokens:5,cached_tokens:0,reasoning_tokens:0,cache_write_tokens:0,reported:true},terminal:terminalPublic,ended_at_ms:100,started_at_ms:1,worker_attached:true,worker_duration_ms:3,worker_segment_started_at_ms:90,response:{...base.response,id:'resp_terminal',output:[terminalMessage],events:[{type:'response.output_item.done',sequence_number:7,item:terminalMessage}],next_sequence:8,reserved_sequence_end:65554,usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false}}};
  const terminalData={...originalData,run:terminalRun,input_tokens:15,measured_messages:2,messages:[{role:'user',content:'Original input'},{role:'assistant',content:'Original paid terminal result'}]};
  const projected=await request('/terminal',terminalData),projectedReplay=await request('/terminal',terminalData);
  assert.deepEqual(projected,projectedReplay);assert.equal(projected.resource_settled,true);assert.equal(projected.resource_hold_retained,false);assert.equal(projected.accounting_error,null);assert.equal(projected.public_terminal_retained,true);
  assert.deepEqual(projected.public_terminal,{...terminalPublic,completed_at:0});assert.equal(projected.response.events.at(-1).sequence_number,65554);assert.equal(projected.response.events.at(-1).type,'response.completed');assert.equal(projected.response.events.length,2);
  assert.equal(projected.input_tokens,15);assert.equal(projected.measured_messages,2);assert.equal(await db.prepare("SELECT execution_finished_at FROM usage_reservations WHERE id='run_terminal'").first('execution_finished_at'),100);
  assert.deepEqual(await db.prepare("SELECT event_key,quantity,amount_microusd FROM usage_ledger WHERE reservation_id='run_terminal'").first(),{event_key:'resource:worker.wall',quantity:13,amount_microusd:13});
  assert.equal(await db.prepare("SELECT COUNT(*) FROM usage_ledger WHERE resource='model'").first('COUNT(*)'),1,'A retained terminal projection cannot create or redispatch a model operation');
  assert.equal(await request('/terminal',{...terminalData,run:{...terminalRun,response:{...terminalRun.response,conversation:{id:'uncommitted'}}}}),null,'Unproven Conversation authority stays fenced');
  async function terminalVariant(suffix,changes){
    const runId=`run_terminal_${suffix}`,responseId=`resp_terminal_${suffix}`;
    await db.batch([
      db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,'owner','session','agent','original-terminal-hash',0)").bind(responseId),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner','session',?,'original-terminal',100,'reserved',0,0)").bind(runId,`run:${runId}`),
    ]);
    return {...terminalData,run:{...terminalRun,...changes,id:runId,terminal:{...terminalPublic,id:responseId},response:{...terminalRun.response,...changes.response,id:responseId}}};
  }
  const retainedBody={...terminalPublic,id:'resp_terminal_retained',completed_at:35,metadata:{retained:'verbatim canonical terminal'}};
  const retainedData=await terminalVariant('retained',{ended_at_ms:35000,response:{status:'completed',completed_at:35,events:[{type:'response.completed',sequence_number:8,response:retainedBody}]}});
  retainedData.run.worker_duration_ms=1;retainedData.run.worker_attached=false;
  const retainedResult=await request('/terminal',retainedData);assert.deepEqual(retainedResult.public_terminal,retainedBody);assert.equal(retainedResult.response.events.length,1,'An already canonical retained terminal cannot be emitted twice');
  const unknownData=await terminalVariant('unknown',{});
  await db.prepare("INSERT INTO resource_observations(run_id,account_id,session_id,event_key,resource,unit,quantity,price_version,observed_at,status) VALUES(?,'owner','session','unresolved.d1','d1','rows_read',NULL,'legacy',NULL,'pending')").bind(unknownData.run.id).run();
  const unknownResult=await request('/terminal',unknownData),unknownReplay=await request('/terminal',unknownData);
  assert.deepEqual(unknownResult,unknownReplay);assert.equal(unknownResult.resource_hold_retained,true);assert.equal(unknownResult.resource_settled,false);assert.equal(unknownResult.accounting_error,'resource_reconciliation_pending');assert.equal(unknownResult.response.status,'completed');
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(unknownData.run.id).first('state'),'reserved','Unknown old observations retain the old funded hold');
  const noEndData=await terminalVariant('noend',{ended_at_ms:null});const noEnd=await request('/terminal',noEndData);
  assert.equal(noEnd.resource_hold_retained,true);assert.equal(noEnd.resource_settled,false);assert.ok(await db.prepare('SELECT execution_finished_at FROM usage_reservations WHERE id=?').bind(noEndData.run.id).first('execution_finished_at'),'Known terminal releases local concurrency without manufacturing a wall-time receipt');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_ledger WHERE reservation_id=?').bind(noEndData.run.id).first('n'),0);
  const nativeModel={...model,protocol:'responses'},nativeRunId='run_native',nativeResponseId='resp_native',nativeEvent=`response:${nativeResponseId}:round:0`,nativeHold='original_native_completion';
  await db.batch([
    db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,'owner','session','agent','native-original-request',0)").bind(nativeResponseId),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner','session',?,'native-original-run',20000,'reserved',0,0)").bind(nativeRunId,`run:${nativeRunId}`),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner','session',?,?,150,'reserved',0,0)").bind(nativeHold,`completion:${nativeRunId}:${nativeEvent}`,JSON.stringify({...receipt,model:nativeModel})),
  ]);
  const rawReasoning={id:'vendor-reasoning',type:'reasoning',status:'completed',summary:[{type:'summary_text',text:'Visible summary.',vendor_secret:'SUMMARY_SECRET'}],content:[{type:'reasoning_text',text:'PRIVATE_REASONING'}],encrypted_content:'VENDOR_PRIVATE_CIPHERTEXT',vendor_secret:'REASONING_SECRET'};
  const rawMessage={id:'vendor-message',type:'message',role:'assistant',status:'completed',phase:'final_answer',vendor_secret:'MESSAGE_SECRET',content:[{type:'output_text',text:'Known native answer 雪',vendor_secret:'PART_SECRET',annotations:[{type:'url_citation',url:'https://source.test',title:'Source',start_index:0,end_index:5,vendor_secret:'CITATION_SECRET'}],logprobs:[{token:'Known',logprob:-0.1,bytes:[75],vendor_secret:'LOGPROB_SECRET',top_logprobs:[{token:'Known',logprob:-0.1,bytes:[75],vendor_secret:'TOP_SECRET'}]}]}]};
  const reasoningId=`item_${nativeResponseId}_7_0`,messageId=`item_${nativeResponseId}_7_1`;
  const binding=createHash('sha256').update(JSON.stringify({base_url:'https://openrouter.ai/api/v1',credential_id:null,model:'legacy-model',owner:'owner',protocol:'responses',provider:'openrouter'})).digest('hex');
  const nativeOutput=[rawReasoning, rawMessage, ...Array.from({length:127}, (_, index) => ({id:`vendor-${index}`,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:`Part ${index}`,annotations:[]}]}))];
  const nativeRun={...known,id:nativeRunId,round:7,response:{...known.response,id:nativeResponseId,model_round_base:7,next_sequence:3,reserved_sequence_end:65554,output:[{id:reasoningId,type:'reasoning',status:'in_progress',summary:[{type:'summary_text',text:'Visible '}]}],events:[{type:'response.output_item.added',sequence_number:0,output_index:0,item:{id:reasoningId,type:'reasoning',status:'in_progress',summary:[]}},{type:'response.reasoning_summary_part.added',sequence_number:1,item_id:reasoningId,output_index:0,summary_index:0,part:{type:'summary_text',text:''}},{type:'response.reasoning_summary_text.delta',sequence_number:2,item_id:reasoningId,output_index:0,summary_index:0,delta:'Visible '}]},pending_completion:{...known.pending_completion,message:{role:'assistant',content:'Known native answer 雪'},native:{status:'completed',provider_response_id:'vendor-response',output:nativeOutput}}};
  const nativeData={record:{...originalData.record,pinned:{model:nativeModel}},messages:[{role:'user',content:'Original native request'}],journal:[{role:'user',content:'Original native request'}],native_context:{history:{source_session_id:'session',generation:'f'.repeat(64),end:1,provider_binding:binding},messages_end:1},run:nativeRun};
  const nativeAdopted=await request('/adopt',nativeData),nativeReplay=await request('/adopt',nativeData);
  assert.deepEqual(nativeAdopted,nativeReplay);assert.deepEqual(nativeAdopted.original_run,nativeRun,'The raw paid native receipt remains unchanged');assert.equal(nativeAdopted.native_projection,1);
  assert.deepEqual(nativeAdopted.response.output.map(item=>item.id),Array.from({length:129},(_, ordinal)=>`item_${nativeResponseId}_7_${ordinal}`));
  assert.equal(nativeAdopted.response.output[1].id,messageId);
  const publicWire=JSON.stringify({output:nativeAdopted.response.output,events:nativeAdopted.response.events});
  for(const secret of ['vendor-','_SECRET','PRIVATE_REASONING','VENDOR_PRIVATE_CIPHERTEXT'])assert.ok(!publicWire.includes(secret),`Private native field leaked: ${secret}`);
  assert.deepEqual(nativeAdopted.journal_append,[nativeRun.pending_completion.message]);assert.equal(nativeAdopted.messages.length,2);assert.equal(nativeAdopted.measured_messages,2,'Session journal retains the original single portable assistant message');
  assert.equal(nativeAdopted.response.events.filter(event=>event.type==='response.reasoning_summary_text.delta').map(event=>event.delta).join(''),'Visible summary.');assert.equal(nativeAdopted.response.events[3].sequence_number,65554);
  const opaque=nativeAdopted.response.output[0].encrypted_content;assert.match(opaque,/^mnri1\./);
  const retainedItem=await request('/native-item',{record:nativeData.record,id:reasoningId,token:opaque});assert.deepEqual(retainedItem.opened,retainedItem.reference);assert.deepEqual(retainedItem.item,rawReasoning,'Opaque native authority resolves the original private paid item');
  assert.deepEqual(await db.prepare('SELECT event_key,provider_request_id,amount_microusd FROM usage_ledger WHERE reservation_id=?').bind(nativeHold).first(),{event_key:nativeEvent,provider_request_id:'original-provider-request',amount_microusd:10});
  assert.equal(await request('/adopt',{...nativeData,native_context:{history:{provider_binding:'0'.repeat(64)}}}),null,'A changed pinned native provider binding remains fenced');
});
