import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root=process.cwd(),owner='legacy-conversation-publication-owner',token='mag_legacy_conversation_local',origin='https://agents.test';
const model={provider:'openrouter',model:'legacy-model',context_window:10000,max_output_tokens:1000};

test('unprepared old Conversation terminals publish under original generation once before canonical clearing',{timeout:45000},async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/legacy-conversation-publication-'));
  const seed=path.join(directory,'seed.mjs'),entry=path.join(directory,'native.mjs');
  await build({stdin:{resolveDir:root,contents:`import{writeChunkJson}from'./apps/worker/src/persistence.ts';export class Seed{constructor(state){this.state=state}async fetch(req){const body=await req.json();for(const[key,value]of Object.entries(body.entries))await writeChunkJson(this.state.storage,key,value);if(body.fail)await this.state.storage.put('fixture.fail-release',true);return Response.json({seeded:true})}}export{Seed as Session,Seed as Session4G,Seed as AuthSession,Seed as ConversationState,Seed as ModelOperation,Seed as FileIngest};export default{async fetch(req,env){const body=await req.clone().json();return env[body.namespace].get(env[body.namespace].idFromName(body.name)).fetch(req)}};`},outfile:seed,bundle:true,format:'esm',platform:'browser'});
  const assets=staticWorkerAssets({data:true});
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as NativeSession,ConversationState as NativeConversation}from'./apps/worker/src/index.ts';export{Session4G,AuthSession,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends NativeSession{async fetch(req){if(new URL(req.url).pathname==='/__test_alarm'){await super.alarm();return new Response(null,{status:204})}return super.fetch(req)}}export class ConversationState extends NativeConversation{async fetch(req){const result=await super.fetch(req);if(new URL(req.url).pathname==='/responses/commit'&&result.ok&&await this.state.storage.get('fixture.fail-release')){await this.state.storage.delete('fixture.fail-release');return new Response('Injected post-commit acknowledgement loss',{status:503})}return result}}export default worker;`},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[assets.plugin]});
  let outbound=0;
  const common={name:'legacy-conversation-publication-fixture',modulesRoot:directory,compatibilityDate:'2026-10-23',compatibilityFlags:['enable_request_signal'],resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([binding,className])=>[binding,{className,useSQLite:true}])),bindings:{APP_ORIGIN:origin,ALLOWED_ORIGIN:origin,ENVIRONMENT:'test',BILLING_MODE:'test',DATA_ENCRYPTION_KEY:randomBytes(32).toString('base64url'),RESOURCE_PRICING_JSON:JSON.stringify({version:'legacy-conversation',tariffs:[{resource:'worker',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1,price_version:'legacy-conversation'},{resource:'durable_object',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'},{resource:'d1',unit:'rows_read',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'},{resource:'d1',unit:'rows_written',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'}]}),MODEL_REGISTRY_JSON:JSON.stringify([model]),MODEL_PRICING_JSON:'{}'},outboundService(){outbound++;throw Error('Retained Conversation terminal cannot generate another model action')}};
  const mf=new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:seed}]}));t.after(()=>mf.dispose());
  let db=await mf.getD1Database('DB');
  for(const name of(await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str=""; out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?,'https://identity.test','legacy',0,0)").bind(owner),
    db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,10000000,0)').bind(owner),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('legacy-agent',?,'Legacy','{}',0,0)").bind(owner),
    db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('legacy-key',?,'Legacy',?,'mag_legacy',0)").bind(owner,createHash('sha256').update(token).digest('base64url')),
  ]);
  async function seedEntries(namespace,name,entries,fail=false){const response=await mf.dispatchFetch(`${origin}/seed`,{method:'POST',body:JSON.stringify({namespace,name,entries,fail})});assert.equal(response.status,200,await response.text());}
  const entitlementNow=Math.floor(Date.now()/1000);
  const subscriptions=[{id:'publication-fixture-go',product_id:'agents',plan_id:'agents-go',status:'active',current_period_start:entitlementNow-10,current_period_end:entitlementNow+3600,entitlements:['agents.access','agents.tier.go']}];
  await db.prepare("INSERT INTO subscription_snapshots(account_id,product_id,subscription_json,fetched_at,valid_until) VALUES(?,'agents',?,?,?)").bind(owner,JSON.stringify(subscriptions),entitlementNow,entitlementNow+300).run();
  const cases=[];
  for(const suffix of['fresh','committed_loss','noappend','generation_mismatch','rejected']){
    const conversation=`conv_${suffix}`,session=`session_${suffix}`,response=`resp_${suffix}`,run=`run_${suffix}`,cleanup=`conv-response:${response}`,at=Date.now();
    const failed=suffix==='noappend';
    const message={id:suffix==='rejected'?'not_a_canonical_model_id':`msg_${response}_0`,type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'Original paid answer 雪',annotations:[],logprobs:[]}]};
    const input={id:`input_${suffix}`,type:'message',role:'user',content:'Original user'};
    const terminal={id:response,object:'response',status:failed?'failed':'completed',created_at:Math.floor(at/1000),completed_at:null,output:failed?[]:[message],conversation:{id:conversation},metadata:{original:suffix},usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
    const record={id:session,owner_id:owner,agent_id:'legacy-agent',status:'running',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,instructions:'Original policy',model,tools:[],skills:[],workspace:false}};
    const namespace=await mf.getDurableObjectNamespace('SESSIONS');
    await db.batch([
      db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,?,'legacy-agent',?,'active',?,'legacy',?,?,'basic1g')").bind(session,owner,namespace.idFromName(`${owner}:${session}`).toString(),JSON.stringify(record),at,at),
      db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,?,'legacy-agent','original-hash',?)").bind(response,owner,session,at),
      db.prepare("INSERT INTO conversation_routes(id,account_id,request_hash,created_at) VALUES(?,?,'original-conversation',?)").bind(conversation,owner,at),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,'original-run',100000,'reserved',0,0)").bind(run,owner,session,`run:${run}`),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,NULL,?,?,100000,'reserved',0,0)").bind(cleanup,owner,`maintenance:${cleanup}`,`account:${Buffer.byteLength(owner)}:${owner}:${cleanup}`),
    ]);
    const data={record,messages:[{role:'user',content:'Original user'},...(failed?[]:[{role:'assistant',content:'Original paid answer 雪'}])],journal_count:failed?1:2,pending:[],input_tokens:15,measured_messages:failed?1:2,run:{id:run,round:1,admitted:true,pending_completion:null,provider_in_flight:false,compaction_in_flight:false,total:{prompt_tokens:10,completion_tokens:5,cached_tokens:0,reported:true},terminal:failed?null:terminal,...(failed?{terminal_error:'original_provider_failure'}:{}),ended_at_ms:null,started_at_ms:at-2000,worker_attached:false,worker_duration_ms:0,response:{id:response,created_at:terminal.created_at,request:{model:'legacy-agent',input:'Original user',store:true},input_items:[input],output:failed?[]:[message],status:'in_progress',events:failed?[]:[{type:'response.output_item.done',sequence_number:7,output_index:0,item:message}],usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},bound_tools:{},conversation:{id:conversation,accepted_revision:0,capacity_generation:suffix==='generation_mismatch'?'generation_wrong':`generation_${suffix}`,prepared:false},next_sequence:9,reserved_sequence_end:65554}}};
    await seedEntries('SESSIONS',`${owner}:${session}`,{'session.v1':data,'journal:0':data.messages[0],...(failed?{}:{'journal:1':data.messages[1]}),...(suffix==='committed_loss'||suffix==='rejected'?{[`response:${response}`]:{...data.run.response,output:[],events:[]}}:{})});
    const conversationRecord={id:conversation,owner,created_at:Math.floor(at/1000),metadata:{},revision:0,deleted:false,items:[],tombstones:[],committed_responses:{},admitted_responses:[response],active_response_id:response,active_session_id:session,active_activated:true,active_capacity_generation:`generation_${suffix}`,pending_expires_at_ms:null,execution_hint:null,quota_header_blocks:0};
    await seedEntries('CONVERSATION_STATE',`${owner}:${conversation}`,{'conversation.v1':conversationRecord,[`admission:${response}`]:{revision:0,item_ids:[],predecessor:null}},suffix==='committed_loss');
    cases.push({suffix,conversation,session,response,run,cleanup,terminal,input});
  }
  const native={...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]};
  await mf.setOptions(convertV4MiniflareOptions(native));db=await mf.getD1Database('DB');
  const cns=await mf.getDurableObjectNamespace('CONVERSATION_STATE');
  for(const item of cases){
    const actor=cns.get(cns.idFromName(`${owner}:${item.conversation}`));
    const reserved=await actor.fetch('https://conversation/responses/reserve',{method:'POST',headers:{'X-Agents-Owner':owner,'Content-Type':'application/json'},body:JSON.stringify({response_id:item.response,session_id:item.session,accepted_revision:0,capacity:{input_items:[item.input],agent_id:'legacy-agent',profile:'basic1g',warmup:false}})});
    assert.equal(reserved.status,200,await reserved.clone().text());assert.equal((await reserved.json()).capacity_generation,`generation_${item.suffix}`);
  }
  async function get(endpoint){const response=await mf.dispatchFetch(`${origin}${endpoint}`,{headers:{Authorization:`Bearer ${token}`}});assert.equal(response.status,200,await response.clone().text());return response.json();}
  for(const item of cases){
    const publicResponse=await get(`/v1/responses/${item.response}`);
    if(['committed_loss','generation_mismatch'].includes(item.suffix))assert.equal(publicResponse.status,'in_progress');
    else if(['noappend','rejected'].includes(item.suffix)){assert.equal(publicResponse.status,'failed');assert.equal(publicResponse.error.code,'server_error');assert.equal(publicResponse.agents_error_code,item.suffix==='rejected'?'conversation_publication_rejected':'original_provider_failure');}
    else assert.deepEqual(publicResponse,item.terminal);
    const session=await get(`/v1/sessions/${item.session}`);
    assert.equal(session.run_id,['committed_loss','generation_mismatch'].includes(item.suffix)?item.run:null);
    const items=await get(`/v1/conversations/${item.conversation}/items?order=asc`);
    assert.equal(items.data.length,['fresh','committed_loss'].includes(item.suffix)?2:0);
    assert.equal(await db.prepare('SELECT generation FROM conversation_response_capacity WHERE account_id=? AND conversation_id=? AND response_id=?').bind(owner,item.conversation,item.response).first('generation'),`generation_${item.suffix}`);
  }
  const lost=cases.find(item=>item.suffix==='committed_loss');
  await mf.setOptions(convertV4MiniflareOptions(native));
  const ns=await mf.getDurableObjectNamespace('SESSIONS');
  assert.equal((await ns.get(ns.idFromName(`${owner}:${lost.session}`)).fetch('https://session/__test_alarm')).status,204);
  assert.equal((await get(`/v1/sessions/${lost.session}`)).run_id,null);
  assert.deepEqual(await get(`/v1/responses/${lost.response}`),lost.terminal);
  const items=await get(`/v1/conversations/${lost.conversation}/items?order=asc`);assert.equal(items.data.length,2,'A committed original append is not repeated after acknowledgement loss');
  assert.equal(items.data[1].content[0].text,'Original paid answer 雪');
  const currentDb=await mf.getD1Database('DB');
  assert.equal(await currentDb.prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE id LIKE 'conv-response:%'").first('n'),5,'Original cleanup funding identity is retained');
  assert.equal(await currentDb.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n'),0);
  assert.equal(outbound,0);
});
