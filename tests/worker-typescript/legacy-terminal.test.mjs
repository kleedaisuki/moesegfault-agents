import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const owner='terminal-owner',key='mag_terminal_local_fixture',origin='https://agents.test';
const model={provider:'openrouter',model:'legacy-model',context_window:10000,max_output_tokens:1000};
const pricing=JSON.stringify({version:'terminal-fixture',tariffs:[{resource:'worker',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1,price_version:'terminal-fixture'},{resource:'durable_object',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1000,price_version:'terminal-fixture'}]});

test('cold original terminal snapshots recover through actual public Session routes and retry only retained accounting',{timeout:45000},async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/legacy-terminal-public-')),seed=path.join(directory,'seed.mjs'),entry=path.join(directory,'native.mjs');
  await build({stdin:{resolveDir:root,contents:`import{writeChunkJson,readChunkJson}from'./apps/worker/src/persistence.ts';export class Session{constructor(state){this.state=state}async fetch(req){const data=await req.json();for(let i=0;i<data.journal.length;i++)await writeChunkJson(this.state.storage,'journal:'+i,data.journal[i]);await this.state.storage.put('journal:count',data.journal.length);for(const receipt of data.fixture_receipts??[])await writeChunkJson(this.state.storage,'chat:terminal:'+receipt.run_id,receipt);await writeChunkJson(this.state.storage,'session.v1',{...data,fixture_receipts:undefined,journal:undefined,journal_count:data.journal.length});return Response.json({seeded:true})}}export{Session as Session4G,Session as AuthSession,Session as ConversationState,Session as ModelOperation,Session as FileIngest};export default{async fetch(req,env){const body=await req.clone().json(),name=body.record.owner_id+':'+body.record.id;return env.SESSIONS.get(env.SESSIONS.idFromName(name)).fetch(req)}};`},outfile:seed,bundle:true,format:'esm',platform:'browser'});
  const fixtureAssets = staticWorkerAssets({ data: true });
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as NativeSession}from'./apps/worker/src/index.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends NativeSession{async fetch(req){if(new URL(req.url).pathname==='/__test_alarm'){await super.alarm();return new Response(null,{status:204})}return super.fetch(req)}}export default worker;`},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins: [fixtureAssets.plugin]});
  const assets = await fixtureAssets.modules(directory);
  let outbound=0;
  const common={name:'legacy-terminal-fixture',modulesRoot:directory,compatibilityDate:'2026-10-23',compatibilityFlags:['enable_request_signal'],resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className])=>[name,{className,useSQLite:true}])),bindings:{OPENROUTER_API_KEY:'local-native-adoption-only',APP_ORIGIN:origin,ALLOWED_ORIGIN:origin,ENVIRONMENT:'test',BILLING_MODE:'test',DATA_ENCRYPTION_KEY:randomBytes(32).toString('base64url'),RESOURCE_PRICING_JSON:pricing,MODEL_REGISTRY_JSON:JSON.stringify([model]),MODEL_PRICING_JSON:'{}'},outboundService(){outbound++;throw Error('A retained terminal must not redispatch paid work');}};
  const mf=new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:seed}]}));t.after(()=>mf.dispose());
  let db=await mf.getD1Database('DB');
  for(const name of(await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?,'https://identity.test','terminal',0,0)").bind(owner),
    db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,100000,0)').bind(owner),
    db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('terminal-key',?,'terminal',?,'mag_terminal',0)").bind(owner,createHash('sha256').update(key).digest('base64url')),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('terminal-agent',?,'Terminal','{}',0,0)").bind(owner),
  ]);
  const cases=[];
  for(const pending of[false,true]){
    const suffix=pending?'pending':'known',session=`legacy_terminal_${suffix}`,response=`resp_terminal_${suffix}`,run=`run_terminal_${suffix}`,at=Date.now(),ended=at-1000;
    const message={id:`msg_terminal_${suffix}`,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Already paid authoritative terminal 雪',annotations:[],logprobs:[]}]};
    const terminal={id:response,object:'response',created_at:Math.floor(at/1000)-10,completed_at:null,status:'completed',output:[message],metadata:{original:'canonical terminal metadata'},usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
    const record={id:session,owner_id:owner,agent_id:'terminal-agent',status:'running',runtime_profile:'basic1g',created_at_ms:at-10000,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,instructions:'Original terminal policy',model,tools:[],skills:[],workspace:false}};
    const namespace=await mf.getDurableObjectNamespace('SESSIONS'),doId=namespace.idFromName(`${owner}:${session}`).toString();
    await db.batch([
      db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,?,'terminal-agent',?,'active',?,'original',?,?,'basic1g')").bind(session,owner,doId,JSON.stringify(record),at-10000,at),
      db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,?,'terminal-agent','original-request',?)").bind(response,owner,session,at),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,'original-run',100,'reserved',0,0)").bind(run,owner,session,`run:${run}`),
    ]);
    if(pending)await db.prepare("INSERT INTO resource_observations(run_id,account_id,session_id,event_key,resource,unit,quantity,price_version,observed_at,status) VALUES(?,?,?,'old.d1','d1','rows_read',NULL,'terminal-fixture',NULL,'pending')").bind(run,owner,session).run();
    const data={record,messages:[{role:'user',content:'Original request'},{role:'assistant',content:message.content[0].text}],journal:[{role:'user',content:'Original request'},{role:'assistant',content:message.content[0].text}],pending:[],input_tokens:15,measured_messages:2,compact_count:0,run:{id:run,round:1,admitted:true,pending_completion:null,provider_in_flight:false,compaction_in_flight:false,total:{prompt_tokens:10,completion_tokens:5,cached_tokens:0,reasoning_tokens:0,cache_write_tokens:0,reported:true},terminal,ended_at_ms:ended,started_at_ms:ended-100,worker_attached:true,worker_duration_ms:3,worker_segment_started_at_ms:ended-10,response:{id:response,created_at:terminal.created_at,request:{model:'terminal-agent',input:'Original request',tools:[],store:true},output:[message],events:[{type:'response.output_item.done',sequence_number:7,output_index:0,item:message}],usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},bound_tools:{},next_sequence:8,reserved_sequence_end:65554}}};
    const seeded=await mf.dispatchFetch(`${origin}/seed`,{method:'POST',body:JSON.stringify(data)});assert.equal(seeded.status,200);
    cases.push({session,response,run,pending,expected:{...terminal,completed_at:Math.floor(ended/1000)}});
  }
  const chats=[];
  for(const retained of[false,true]){
    const session=`legacy_chat_${retained?'receipt':'prepared'}`,run=`run_${(retained?'a':'b').repeat(32)}`,at=Date.now();
    const final={role:'assistant',content:'Old Chat terminal 雪 survives without a Response route.'};
    const journal=[{role:'assistant',content:'A previous independent run must not leak.'},{role:'user',content:'Original Chat request'},final];
    const usage={prompt_tokens:10,completion_tokens:5,total_tokens:15,prompt_tokens_details:{cached_tokens:0}};
    const completion={id:run,object:'chat.completion',created:Math.floor(at/1000)-2,model:'terminal-agent',choices:[{index:0,message:final,finish_reason:'stop'}],usage};
    const terminal={id:run,object:'chat.completion.chunk',created:completion.created,model:'terminal-agent',choices:[{index:0,delta:{},finish_reason:'stop'}],usage};
    const receipt={version:1,run_id:run,source_begin:1,source_end:3,final_message:2,completion:{...completion,choices:[{index:0,finish_reason:'stop'}]},error:null,terminal};
    const record={id:session,owner_id:owner,agent_id:'terminal-agent',status:'running',runtime_profile:'basic1g',created_at_ms:at-10000,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,instructions:'Original Chat policy',model,tools:[],skills:[],workspace:false}};
    const namespace=await mf.getDurableObjectNamespace('SESSIONS');
    await db.batch([
      db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,?,'terminal-agent',?,'active',?,'old-chat',?,?,'basic1g')").bind(session,owner,namespace.idFromName(`${owner}:${session}`).toString(),JSON.stringify(record),at-10000,at),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,'old-chat',100,'reserved',0,0)").bind(run,owner,session,`run:${run}`),
    ]);
    const data={record,messages:journal,journal,pending:[],input_tokens:15,measured_messages:3,fixture_receipts:retained?[receipt]:[],run:{id:run,source_begin:1,round:1,admitted:true,total:{prompt_tokens:10,completion_tokens:5,total_tokens:15,cached_tokens:0,reported:true},pending_completion:null,provider_in_flight:false,compaction_in_flight:false,terminal:completion,ended_at_ms:at-1000,started_at_ms:at-2000,worker_attached:false,worker_duration_ms:0}};
    assert.equal((await mf.dispatchFetch(`${origin}/seed`,{method:'POST',body:JSON.stringify(data)})).status,200);
    chats.push({session,run,expected:{run_id:run,status:'completed',text:final.content,completion,terminal}});
  }
  const nativeSession='legacy_native_pending',nativeResponse='resp_native_pending',nativeRun=`run_${'d'.repeat(32)}`,nativeModel={...model,protocol:'responses'},nativeAt=Date.now();
  const nativeRecord={id:nativeSession,owner_id:owner,agent_id:'terminal-agent',status:'running',runtime_profile:'basic1g',created_at_ms:nativeAt,last_input_at_ms:nativeAt,input_revision:1,pinned:{agent_revision:1,instructions:'Original native policy',model:nativeModel,tools:[],skills:[],workspace:false}};
  const nativeReasoning={id:'vendor-reasoning',type:'reasoning',status:'completed',encrypted_content:'PRIVATE_VENDOR_CIPHER',content:[{text:'PRIVATE_THOUGHT'}],summary:[{type:'summary_text',text:'Public summary 雪',vendor_secret:'PRIVATE_SUMMARY'}],vendor_secret:'PRIVATE_REASONING_EXTENSION'};
  const nativeMessage={id:'vendor-message',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Original native answer.',vendor_secret:'PRIVATE_PART',annotations:[{type:'url_citation',start_index:0,end_index:8,url:'https://source.test',title:'Source',vendor_secret:'PRIVATE_CITATION'}]}],vendor_secret:'PRIVATE_MESSAGE'};
  const nativeBinding=createHash('sha256').update(JSON.stringify({base_url:'https://openrouter.ai/api/v1',credential_id:null,model:nativeModel.model,owner,protocol:'responses',provider:'openrouter'})).digest('hex');
  const nativeNamespace=await mf.getDurableObjectNamespace('SESSIONS');
  await db.batch([
    db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,?,'terminal-agent',?,'active',?,'native-original',?,?,'basic1g')").bind(nativeSession,owner,nativeNamespace.idFromName(`${owner}:${nativeSession}`).toString(),JSON.stringify(nativeRecord),nativeAt,nativeAt),
    db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,?,'terminal-agent','native-original-request',?)").bind(nativeResponse,owner,nativeSession,nativeAt),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,'native-original-run',100,'reserved',0,0)").bind(nativeRun,owner,nativeSession,`run:${nativeRun}`),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('public-native-completion',?,?,?, ?,150,'reserved',0,0)").bind(owner,nativeSession,`completion:${nativeRun}:response:${nativeResponse}:round:0`,JSON.stringify({model:nativeModel,input_upper_bound:100,price:{input_microusd_per_million:300000,cached_input_microusd_per_million:6000,output_microusd_per_million:1200000,revision:'original-native-price'}})),
  ]);
  const nativeInput={role:'user',content:'Native original request'},nativePaid={id:'vendor-response',model:nativeModel.model,finish_reason:'stop',message:{role:'assistant',content:'Original native answer.'},usage:{reported:true,prompt_tokens:10,completion_tokens:5,cached_tokens:0,reasoning_tokens:0,cache_write_tokens:0,cost:0.00001,provider_request_id:'original-native-request'},native:{provider_response_id:'vendor-response',status:'completed',output:[nativeReasoning,nativeMessage]}};
  const nativeData={record:nativeRecord,messages:[nativeInput],journal:[nativeInput],pending:[],input_tokens:10,native_context:{history:{source_session_id:nativeSession,generation:'f'.repeat(64),end:1,provider_binding:nativeBinding},messages_end:1},run:{id:nativeRun,round:7,admitted:true,total:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},pending_completion:nativePaid,provider_in_flight:false,compaction_in_flight:false,started_at_ms:nativeAt,response:{id:nativeResponse,model_round_base:7,created_at:Math.floor(nativeAt/1000),request:{model:'terminal-agent',input:'Native original request',tools:[],store:true},output:[],events:[{type:'response.created',sequence_number:0}],next_sequence:1,reserved_sequence_end:65554,status:'in_progress',usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},bound_tools:{}}}};
  assert.equal((await mf.dispatchFetch(`${origin}/seed`,{method:'POST',body:JSON.stringify(nativeData)})).status,200);
  const nativeOptions=convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:entry},...assets]});
  await mf.setOptions(nativeOptions);db=await mf.getD1Database('DB');
  async function get(route){const reply=await mf.dispatchFetch(origin+route,{headers:{Authorization:`Bearer ${key}`}});assert.equal(reply.status,200,await reply.clone().text());return reply;}
  for(const item of cases){
    assert.deepEqual(await(await get(`/v1/responses/${item.response}`)).json(),item.expected,'GET retains the authoritative original public body');
    const snapshot=await(await get(`/v1/sessions/${item.session}`)).json();assert.equal(snapshot.run_id,null);assert.equal(snapshot.context_tokens,15);assert.equal(snapshot.billing_pending,item.pending);
    const expired=await mf.dispatchFetch(`${origin}/v1/responses/${item.response}?stream=true`,{headers:{Authorization:`Bearer ${key}`}});assert.equal(expired.status,410);assert.equal((await expired.json()).error.code,'event_cursor_expired');
    const events=(await(await get(`/v1/responses/${item.response}?stream=true&starting_after=6&include_obfuscation=false`)).text()).split('\n\n').flatMap(frame=>{const data=frame.split('\n').find(line=>line.startsWith('data:'));return data?[JSON.parse(data.slice(5))]:[];});
    assert.equal(events.at(-1).sequence_number,65554);assert.deepEqual(events.at(-1).response,item.expected);
    assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(item.run).first('state'),item.pending?'reserved':'settled');
  }
  for(const item of chats){
    const ns=await mf.getDurableObjectNamespace('SESSIONS'),stub=ns.get(ns.idFromName(`${owner}:${item.session}`));
    const receipt=await stub.fetch(`https://session/chat-runs/${item.run}`);assert.equal(receipt.status,200,await receipt.clone().text());assert.deepEqual(await receipt.json(),item.expected);
    const status=await(await get(`/v1/sessions/${item.session}`)).json();assert.equal(status.run_id,null);assert.equal(status.context_tokens,15);assert.equal(status.input_revision,1);assert.equal(status.billing_pending,false);
    assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(item.run).first('state'),'settled');
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM response_routes WHERE session_id=?').bind(item.session).first('n'),0,'Old Chat adoption cannot manufacture a Response route');
  }
  const nativePublic=await(await get(`/v1/responses/${nativeResponse}?include%5B%5D=reasoning.encrypted_content`)).json();assert.equal(nativePublic.status,'completed');assert.deepEqual(nativePublic.output.map(item=>item.id),[`item_${nativeResponse}_7_0`,`item_${nativeResponse}_7_1`]);assert.match(nativePublic.output[0].encrypted_content,/^mnri1\./);
  assert.equal((await(await get(`/v1/responses/${nativeResponse}`)).json()).output[0].encrypted_content,undefined,'The original include projection still hides reasoning handles by default');
  const nativeWire=await(await get(`/v1/responses/${nativeResponse}?stream=true&include_obfuscation=false&include%5B%5D=reasoning.encrypted_content`)).text();
  for(const fragment of['PRIVATE_','vendor-']){assert.ok(!JSON.stringify(nativePublic).includes(fragment),`Public native GET leaked ${fragment}`);assert.ok(!nativeWire.includes(fragment),`Public native SSE leaked ${fragment}`);}
  const nativeStatus=await(await get(`/v1/sessions/${nativeSession}`)).json();assert.equal(nativeStatus.messages.length,2);assert.equal(nativeStatus.messages.at(-1).content,'Original native answer.');assert.ok(!JSON.stringify(nativeStatus.messages).includes('_native_item'));
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE reservation_id='public-native-completion'").first('n'),1);
  const pending=cases.find(item=>item.pending);
  await db.prepare("UPDATE resource_observations SET quantity='0',observed_at=?,status='observed' WHERE run_id=? AND event_key='old.d1'").bind(Date.now(),pending.run).run();
  const ns=await mf.getDurableObjectNamespace('SESSIONS'),stub=ns.get(ns.idFromName(`${owner}:${pending.session}`));
  const reconciled=await stub.fetch('https://session/__test_alarm');assert.equal(reconciled.status,204,await reconciled.clone().text());
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(pending.run).first('state'),'settled','A delayed real observation retries the retained original accounting hold');
  assert.deepEqual(await(await get(`/v1/responses/${pending.response}`)).json(),pending.expected,'Accounting retry cannot rewrite the public result');
  assert.equal((await(await get(`/v1/sessions/${pending.session}`)).json()).billing_pending,false);
  await mf.setOptions(nativeOptions);db=await mf.getD1Database('DB');
  for(const item of cases)assert.deepEqual(await(await get(`/v1/responses/${item.response}`)).json(),item.expected,'A second cold reload preserves the same public terminal');
  for(const item of chats){const ns=await mf.getDurableObjectNamespace('SESSIONS'),reply=await ns.get(ns.idFromName(`${owner}:${item.session}`)).fetch(`https://session/chat-runs/${item.run}`);assert.equal(reply.status,200);assert.deepEqual(await reply.json(),item.expected,'Old Chat source-span and original terminal survive a second cold reload');}
  assert.deepEqual(await(await get(`/v1/responses/${nativeResponse}?include%5B%5D=reasoning.encrypted_content`)).json(),nativePublic,'Cold replay retains the same canonical IDs and opaque reasoning token');
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='worker'").first('n'),4);assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n'),1);assert.equal(outbound,0);
});
