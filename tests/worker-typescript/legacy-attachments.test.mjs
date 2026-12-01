import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root=process.cwd(),owner='legacy-attachment-owner',token='mag_legacy_conversation_local',origin='https://agents.test';
const model={provider:'openrouter',model:'legacy-model',context_window:10000,max_output_tokens:1000};

test('old attachment terminals release pins only after canonical completion and preserve active source files',{timeout:45000},async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/legacy-attachment-'));
  const seed=path.join(directory,'seed.mjs'),entry=path.join(directory,'native.mjs');
  await build({stdin:{resolveDir:root,contents:`import{writeChunkJson}from'./apps/worker/src/persistence.ts';export class Seed{constructor(state){this.state=state}async fetch(req){const body=await req.json();for(const[key,value]of Object.entries(body.entries))await writeChunkJson(this.state.storage,key,value);if(body.fail)await this.state.storage.put('fixture.fail-release',true);return Response.json({seeded:true})}}export{Seed as Session,Seed as Session4G,Seed as AuthSession,Seed as ConversationState,Seed as ModelOperation,Seed as FileIngest};export default{async fetch(req,env){const body=await req.clone().json();return env[body.namespace].get(env[body.namespace].idFromName(body.name)).fetch(req)}};`},outfile:seed,bundle:true,format:'esm',platform:'browser'});
  const assets=staticWorkerAssets({data:true});
  await build({stdin:{resolveDir:root,contents:`import worker,{Session as NativeSession}from'./apps/worker/src/index.ts';import{readChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends NativeSession{constructor(state,env){const db=new Proxy(env.DB,{get(target,key){if(key!=='prepare'){const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}return sql=>{const statement=target.prepare(sql);if(!sql.startsWith('DELETE FROM file_attachment_pins'))return statement;const wrap=stmt=>new Proxy(stmt,{get(value,member){if(member==='bind')return(...args)=>{if(args.length!==3)throw Error('Pin release lost three-part ownership');return wrap(value.bind(...args))};if(member==='run')return async()=>{const data=await readChunkJson(state.storage,'session.v1');if(data.run)throw Error('Attachment release preceded canonical run clearing');const receipt=await readChunkJson(state.storage,'typescript.response:'+data.response_head);if(!receipt||!['completed','failed','cancelled','incomplete'].includes(receipt.status))throw Error('Attachment release preceded durable public terminal');if(await state.storage.get('fixture.fail-release')){await state.storage.delete('fixture.fail-release');throw Error('Injected attachment DELETE failure')}return value.run()};const result=Reflect.get(value,member);return typeof result==='function'?result.bind(value):result}});return wrap(statement)}}});super(state,{...env,DB:db})}async fetch(req){if(new URL(req.url).pathname==='/__test_alarm'){await super.alarm();return new Response(null,{status:204})}return super.fetch(req)}}export default worker;`},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[assets.plugin]});
  let outbound=0;
  const common={name:'legacy-attachment-fixture',modulesRoot:directory,compatibilityDate:'2026-10-23',compatibilityFlags:['enable_request_signal'],resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([binding,className])=>[binding,{className,useSQLite:true}])),bindings:{APP_ORIGIN:origin,ALLOWED_ORIGIN:origin,ENVIRONMENT:'test',BILLING_MODE:'test',DATA_ENCRYPTION_KEY:randomBytes(32).toString('base64url'),RESOURCE_PRICING_JSON:JSON.stringify({version:'legacy-conversation',tariffs:[{resource:'worker',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1,price_version:'legacy-conversation'},{resource:'durable_object',unit:'wall_ms',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'},{resource:'d1',unit:'rows_read',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'},{resource:'d1',unit:'rows_written',microusd_numerator:1,quantity_denominator:1000,price_version:'legacy-conversation'}]}),MODEL_REGISTRY_JSON:JSON.stringify([model]),MODEL_PRICING_JSON:'{}'},outboundService(){outbound++;throw Error('Retained attachment terminal cannot generate another model action')}};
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
  await db.prepare("INSERT INTO spaces(id,account_id,name,created_at_ms,updated_at_ms) VALUES('legacy-space',?,'Legacy Space',0,0)").bind(owner).run();
  async function seedEntries(namespace,name,entries,fail=false){const response=await mf.dispatchFetch(`${origin}/seed`,{method:'POST',body:JSON.stringify({namespace,name,entries,fail})});assert.equal(response.status,200,await response.text());}
  const cases=[];
  for(const suffix of['known','retry','active']){
    const session=`session_${suffix}`,response=`resp_${suffix}`,run=`run_${suffix}`,file=`file_${suffix}`,at=Date.now();
    const message={id:`msg_${suffix}`,type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'Original attachment answer 雪',annotations:[],logprobs:[]}]};
    const terminal={id:response,object:'response',status:'completed',created_at:Math.floor(at/1000),completed_at:Math.floor((at-1000)/1000),output:[message],metadata:{original:suffix},usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
    const record={id:session,owner_id:owner,agent_id:'legacy-agent',status:'running',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,instructions:'Original attachment policy',model,tools:[],skills:[],workspace:false}};
    const namespace=await mf.getDurableObjectNamespace('SESSIONS');
    await db.batch([
      db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,?,'legacy-agent',?,'active',?,'legacy',?,?,'basic1g')").bind(session,owner,namespace.idFromName(`${owner}:${session}`).toString(),JSON.stringify(record),at,at),
      db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,?,'legacy-agent','original-hash',?)").bind(response,owner,session,at),
      db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,?,?,'original-run',100,'reserved',0,0)").bind(run,owner,session,`run:${run}`),
      db.prepare("INSERT INTO space_files(id,account_id,space_id,filename,purpose,content_type,object_key,bytes,sha256,status,reservation_id,created_at_ms,updated_at_ms,recovery_at_ms,upload_outcome,upload_operations) VALUES(?,?,'legacy-space','source.txt','user_data','text/plain',?,3,?,'processed','original-upload',0,0,0,'stored',1)").bind(file,owner,`object/${file}`,'a'.repeat(64)),
      db.prepare('INSERT INTO file_attachment_pins(response_id,file_id,account_id,session_id,object_key,sha256,bytes,created_at_ms) VALUES(?,?,?,?,?,?,3,0)').bind(response,file,owner,session,`object/${file}`,'a'.repeat(64)),
    ]);
    await(await mf.getR2Bucket('WORKSPACES')).put(`object/${file}`,'abc');
    const attachment={id:file,account_id:owner,status:'processed',object_key:`object/${file}`,sha256:'a'.repeat(64),bytes:3};
    const data={record,messages:[{role:'user',content:'Read retained source'},{role:'assistant',content:'Original attachment answer 雪'}],journal_count:2,pending:[],input_tokens:15,measured_messages:2,run:{id:run,round:1,admitted:true,pending_completion:null,provider_in_flight:false,compaction_in_flight:false,total:{prompt_tokens:10,completion_tokens:5,cached_tokens:0,reported:true},terminal,ended_at_ms:at-1000,started_at_ms:at-2000,worker_attached:false,worker_duration_ms:0,response:{id:response,created_at:terminal.created_at,request:{model:'legacy-agent',input:'Read retained source',store:true},input_items:[{id:`input_${suffix}`,type:'message',role:'user',content:'Read retained source'}],output:[message],status:'completed',events:[{type:'response.completed',sequence_number:8,response:terminal}],attachments:[attachment],attachments_ready:1,usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,reported:false},bound_tools:suffix==='active'?{web_search:'original-owned-search'}:{},next_sequence:9,reserved_sequence_end:65554}}};
    await seedEntries('SESSIONS',`${owner}:${session}`,{'session.v1':data,'journal:0':data.messages[0],'journal:1':data.messages[1]},suffix==='retry');
    cases.push({suffix,session,response,run,file,terminal});
  }
  const native={...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]};
  await mf.setOptions(convertV4MiniflareOptions(native));db=await mf.getD1Database('DB');
  async function get(endpoint){const response=await mf.dispatchFetch(`${origin}${endpoint}`,{headers:{Authorization:`Bearer ${token}`}});assert.equal(response.status,200,await response.clone().text());return response.json();}
  for(const item of cases){
    assert.deepEqual(await get(`/v1/responses/${item.response}`),item.terminal);
    assert.equal((await get(`/v1/sessions/${item.session}`)).run_id,item.suffix==='active'?item.run:null);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM file_attachment_pins WHERE response_id=?').bind(item.response).first('n'),item.suffix==='known'?0:1);
  }
  const ns=await mf.getDurableObjectNamespace('SESSIONS'),active=cases[2],stub=ns.get(ns.idFromName(`${owner}:${active.session}`));
  const wrong=await stub.fetch('https://session/attachment-pins/reconcile',{method:'POST',body:JSON.stringify({owner:'wrong-owner',response_id:active.response})});assert.equal(wrong.status,403);
  const retained=await stub.fetch('https://session/attachment-pins/reconcile',{method:'POST',body:JSON.stringify({owner,response_id:active.response})});assert.equal(retained.status,200);assert.equal((await retained.json()).released,false,'Retained public terminal cannot release a still-active legacy run');
  await assert.rejects(()=>db.prepare("UPDATE space_files SET status='deleting' WHERE id=?").bind(active.file).run(),/file_in_use/);
  const retry=cases[1];
  await mf.setOptions(convertV4MiniflareOptions(native));
  const reloaded=await mf.getDurableObjectNamespace('SESSIONS');
  assert.equal((await reloaded.get(reloaded.idFromName(`${owner}:${retry.session}`)).fetch('https://session/__test_alarm')).status,204);
  db=await mf.getD1Database('DB');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM file_attachment_pins WHERE response_id=?').bind(retry.response).first('n'),0,'Cold alarm retries only the exact original pin DELETE');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM file_attachment_pins WHERE response_id=?').bind(active.response).first('n'),1,'Cleanup for another response cannot erase active source ownership');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_reservations').first('n'),3,'Pin cleanup creates no separate funding or model reservation');
  const blockedDelete=await mf.dispatchFetch(`${origin}/v1/files/${active.file}`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}});assert.equal(blockedDelete.status,409,await blockedDelete.clone().text());assert.equal((await blockedDelete.json()).error.code,'file_in_use');
  assert.ok(await(await mf.getR2Bucket('WORKSPACES')).head(`object/${active.file}`));
  const deleted=await mf.dispatchFetch(`${origin}/v1/files/${retry.file}`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}});assert.equal(deleted.status,200,await deleted.clone().text());assert.equal((await deleted.json()).deleted,true);
  assert.equal(await(await mf.getR2Bucket('WORKSPACES')).head(`object/${retry.file}`),null);
  for(const item of cases.slice(0,2))assert.deepEqual(await get(`/v1/responses/${item.response}`),item.terminal);
  assert.equal(outbound,0);
});
