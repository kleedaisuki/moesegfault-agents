import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd(), owner = 'program-owner', key = 'mag_program_legacy_fixture';
test('cold legacy program cancellation retains the published handoff, original receipts and unknown funding', { timeout: 30000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/legacy-programmatic-'));
  const seed = path.join(directory, 'seed.mjs'), entry = path.join(directory, 'native.mjs');
  await build({ stdin: { resolveDir: root, contents: `import{writeChunkJson}from'./apps/worker/src/persistence.ts';export class Session{constructor(state){this.state=state}async fetch(req){const data=await req.json();await writeChunkJson(this.state.storage,'session.v1',data.session);await writeChunkJson(this.state.storage,'response:'+data.response.id,data.response);await writeChunkJson(this.state.storage,data.operation+':state',data.program);await writeChunkJson(this.state.storage,data.operation,data.receipt);return Response.json({seeded:true})}}export{Session as Session4G,Session as AuthSession,Session as ConversationState,Session as ModelOperation,Session as FileIngest};export default{fetch(req,env){return env.SESSIONS.get(env.SESSIONS.idFromName('${owner}:legacy-program')).fetch(req)}};` }, outfile: seed, bundle: true, format: 'esm', platform: 'browser' });
  const assets = staticWorkerAssets({ data: true });
  await build({ stdin: { resolveDir: root, contents: `import worker,{Session as NativeSession}from'./apps/worker/src/index.ts';import{readChunkJson}from'./apps/worker/src/persistence.ts';export{Session4G,AuthSession,ConversationState,ModelOperation,FileIngest}from'./apps/worker/src/index.ts';export class Session extends NativeSession{constructor(state,env){super(state,env);this.fixtureStorage=state.storage}async fetch(req){if(new URL(req.url).pathname==='/__snapshot')return Response.json(await readChunkJson(this.fixtureStorage,'session.v1'));if(new URL(req.url).pathname==='/__program')return Response.json({program:await readChunkJson(this.fixtureStorage,'programmatic:original-operation:state'),receipt:await readChunkJson(this.fixtureStorage,'programmatic:original-operation')});return super.fetch(req)}}export default worker;` }, outfile: entry, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  let outbound = 0;
  const common = { name: 'legacy-program-fixture', modulesRoot: directory, compatibilityDate: '2026-10-23', compatibilityFlags: ['enable_request_signal'], resourcePersistencePath: path.join(directory, 'storage'), d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'], durableObjects: Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className]) => [name,{className,useSQLite:true}])), bindings: { OPENROUTER_API_KEY:'synthetic-unused-provider', APP_ORIGIN:'https://agents.test', ALLOWED_ORIGIN:'https://agents.test', ENVIRONMENT:'test', BILLING_MODE:'test', DATA_ENCRYPTION_KEY:randomBytes(32).toString('base64url'), RESOURCE_PRICING_JSON:'{"version":"fixture","tariffs":[]}', MODEL_REGISTRY_JSON:'[]', MODEL_PRICING_JSON:'{}' }, outboundService() { outbound++; throw Error('A lost program heap must not replay an effect or inference'); } };
  const mf = new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:seed}]}));
  t.after(() => mf.dispose());
  let db = await mf.getD1Database('DB');
  for (const name of (await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort()) {
    const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr); await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  const at=Date.now(), run='run_legacy_program', response='resp_legacy_program', operation='programmatic:original-operation';
  const model={provider:'openrouter',model:'legacy-model',context_window:10000,max_output_tokens:1000};
  const record={id:'legacy-program',owner_id:owner,agent_id:'legacy-agent',status:'running',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,instructions:'Original policy',model,tools:[],skills:[],workspace:false}};
  const ns=await mf.getDurableObjectNamespace('SESSIONS'), doId=ns.idFromName(`${owner}:legacy-program`).toString();
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?,'https://identity.test','fixture',0,0)").bind(owner),
    db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,100000,0)').bind(owner),
    db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('program-key',?,'program',?,'mag_program',0)").bind(owner,createHash('sha256').update(key).digest('base64url')),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('legacy-agent',?,'Program','{}',0,0)").bind(owner),
    db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES('legacy-program',?,'legacy-agent',?,'active',?,'original',?,?,'basic1g')").bind(owner,doId,JSON.stringify(record),at,at),
    db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,?,'legacy-program','legacy-agent','original',?)").bind(response,owner,at),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,?,'legacy-program',?,'original',100,'reserved',0,0)").bind(run,owner,`run:${run}`),
  ]);
  await db.prepare("UPDATE agents SET config_json=? WHERE id='legacy-agent'").bind(JSON.stringify({id:'legacy-agent',name:'Program',revision:1,...record.pinned})).run();
  const call={id:'call_item',type:'function_call',call_id:'call_nested',name:'client',arguments:'{}',status:'completed',caller:{type:'program',caller_id:'call_original_program'}};
  const terminal={id:response,object:'response',created_at:Math.floor(at/1000),completed_at:Math.floor(at/1000),status:'completed',output:[call],usage:{input_tokens:10,output_tokens:5,total_tokens:15},metadata:{retained:'Original completed client handoff'}};
  const pause={operation,run,response,expires_at_ms:at+300000,inputs:[]};
  const retained={...terminal,request:{model:'legacy-agent',input:'Original program request',store:true,background:true,tools:[]},programmatic:pause,events:[{type:'response.completed',sequence_number:6,response:terminal}],usage:{prompt_tokens:10,completion_tokens:5,cached_tokens:0},bound_tools:{},general_pending_calls:[{kind:'function',call_id:'call_nested',name:'client'}]};
  const program={scope:{owner,session:'legacy-program',response},item_id:'prog_original',call_id:'call_original_program',fingerprint:'original-fingerprint',code:'await tools.client({});',code_hash:'original-code-hash',policy:{},expires_at_ms:pause.expires_at_ms,phase:{state:'waiting'},calls:[{sequence:0,path:['client'],arguments:{},call_id:'call_nested',item_id:'call_item',state:{state:'client_pending'}}],resolution_count:0,runtime_acknowledged:0};
  const receipt={arguments_hash:'original',runtime:{worker_id:'original-worker'},admission:{attempt_id:'original-attempt'},native_receipt:{request:'original-request'},native_valid:true,capacity_receipt:null,metering_gap:{code:'unknown_capacity'}};
  const data={record,messages:[{role:'user',content:'Original program request'}],journal:[{role:'user',content:'Original program request'}],pending:[],response_head:response,run:{id:run,admitted:true,round:1,pending_completion:null,provider_in_flight:false,compaction_in_flight:false,worker_attached:false,worker_duration_ms:20,total:{prompt_tokens:10,completion_tokens:5,cached_tokens:0,reported:true},response:retained}};
  assert.equal((await mf.dispatchFetch('https://agents.test/seed',{method:'POST',body:JSON.stringify({session:data,response:retained,operation,program,receipt})})).status,200);
  const options=convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]});
  await mf.setOptions(options); db=await mf.getD1Database('DB');
  const headers={Authorization:`Bearer ${key}`,'Content-Type':'application/json'};
  async function request(method,route,body,status=200) {const reply=await mf.dispatchFetch(`https://agents.test${route}`,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(reply.status,status,await reply.clone().text());return reply.json();}
  assert.deepEqual(await request('GET',`/v1/responses/${response}`),terminal);
  assert.deepEqual(await request('POST',`/v1/responses/${response}/cancel`,{}),terminal);
  const nativeNs=await mf.getDurableObjectNamespace('SESSIONS'),stub=nativeNs.get(nativeNs.idFromString(doId));
  let snapshot=await(await stub.fetch('https://session/__snapshot')).json();
  assert.equal(snapshot.run.response.cancel_requested,true);
  assert.deepEqual(snapshot.run.response.events,retained.events,'Cancellation cannot rewrite the published terminal or disclosed cursor');
  assert.deepEqual(await request('POST',`/v1/responses/${response}/cancel`,{}),terminal);
  const failure=await request('POST','/v1/responses',{model:'legacy-agent',previous_response_id:response,input:[]},409);
  assert.equal(failure.error.code,'program_not_active');
  assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(run).first('state'),'reserved');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').first('n'),0);
  await mf.setOptions(options);
  assert.deepEqual(await request('GET',`/v1/responses/${response}`),terminal);
  const coldNs=await mf.getDurableObjectNamespace('SESSIONS'),coldStub=coldNs.get(coldNs.idFromString(doId));
  snapshot=await(await coldStub.fetch('https://session/__snapshot')).json();
  assert.equal(snapshot.run.response.cancel_requested,true);
  assert.deepEqual(await(await coldStub.fetch('https://session/__program')).json(),{program,receipt},'Cancellation retains the exact original unknown runtime/effect evidence');
  assert.equal(outbound,0);
});
