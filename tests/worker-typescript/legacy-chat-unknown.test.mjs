import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
test('old Chat cold unknown provider outcome retains both funded identities and an immutable failed receipt',{timeout:30000},async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/legacy-chat-unknown-')),seed=path.join(directory,'seed.mjs'),entry=path.join(directory,'native.mjs');
  await build({stdin:{resolveDir:root,contents:`import{writeChunkJson}from'./apps/worker/src/persistence.ts';export class Session{constructor(state){this.state=state}async fetch(req){const data=await req.json();for(const[index,message]of data.journal.entries())await writeChunkJson(this.state.storage,'journal:'+index,message);await writeChunkJson(this.state.storage,'session.v1',{...data,journal:undefined,journal_count:data.journal.length});await this.state.storage.put('journal:count',data.journal.length);return new Response(null,{status:204})}}export default{fetch(req,env){return env.SESSIONS.get(env.SESSIONS.idFromName('owner:session')).fetch(req)}};`},outfile:seed,bundle:true,format:'esm',platform:'browser'});
  const assets=staticWorkerAssets({data:true});
  await build({stdin:{resolveDir:root,contents:`export{Session}from'./apps/worker/src/session.ts';export default{fetch(req,env){return env.SESSIONS.get(env.SESSIONS.idFromName('owner:session')).fetch(req)}};`},outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[assets.plugin]});
  const deployment=JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
  let outbound=0;
  const common={modulesRoot:directory,compatibilityDate:'2026-10-23',resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:{SESSIONS:{className:'Session',useSQLite:true}},bindings:{RESOURCE_PRICING_JSON:deployment.env.staging.vars.RESOURCE_PRICING_JSON,RUN_RESOURCE_RESERVATION_MICROUSD:'20000',FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000'},outboundService(){outbound++;throw Error('An unknown old provider dispatch must not be replayed');}};
  const mf=new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:seed}]}));t.after(()=>mf.dispose());
  let db=await mf.getD1Database('DB');
  for(const name of(await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  const runId=`run_${'c'.repeat(32)}`,at=Date.now(),model={provider:'openrouter',model:'legacy-model',context_window:10000,max_output_tokens:1000};
  const record={id:'session',owner_id:'owner',agent_id:'agent',status:'running',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:1,pinned:{agent_revision:1,model,instructions:'Original Chat policy',tools:[],skills:[],workspace:false}};
  const namespace=await mf.getDurableObjectNamespace('SESSIONS');
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('owner','https://identity.test','unknown-chat',0,0)"),
    db.prepare("INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES('owner',100000,0)"),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent','owner','Old Chat','{}',0,0)"),
    db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES('session','owner','agent',?,'active',?,'old-chat',?,?,'basic1g')").bind(namespace.idFromName('owner:session').toString(),JSON.stringify(record),at,at),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner','session',?,'original-run',20000,'reserved',0,0)").bind(runId,`run:${runId}`),
    db.prepare("INSERT INTO usage_reservations(id,account_id,session_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES('original-chat-completion','owner','session',?,'original-model',150,'reserved',0,0)").bind(`completion:${runId}:round:0`),
  ]);
  const journal=[{role:'user',content:'Accepted original input; unconfirmed provider output must not be fabricated.'}],run={id:runId,source_begin:0,round:0,admitted:true,total:{prompt_tokens:0,completion_tokens:0,total_tokens:0,cached_tokens:0,reported:false},pending_completion:null,provider_in_flight:true,compaction_in_flight:false,started_at_ms:at,worker_attached:true,worker_segment_started_at_ms:at};
  assert.equal((await mf.dispatchFetch('https://session/seed',{method:'POST',body:JSON.stringify({record,messages:journal,journal,run,pending:[],input_tokens:0})})).status,204);
  const native=convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]});await mf.setOptions(native);db=await mf.getD1Database('DB');
  async function get(route){const reply=await mf.dispatchFetch('https://session'+route);assert.equal(reply.status,200,await reply.clone().text());return reply.json();}
  const status=await get('/view');assert.equal(status.run_id,null);assert.equal(status.last_error,'provider_outcome_unknown');
  const receipt=await get(`/chat-runs/${runId}`);assert.equal(receipt.run_id,runId);assert.equal(receipt.status,'failed');assert.equal(receipt.completion,null);assert.equal(receipt.text,'');assert.equal(receipt.terminal.error.code,'provider_outcome_unknown');assert.equal(receipt.terminal.choices,undefined);
  await mf.setOptions(native);db=await mf.getD1Database('DB');assert.deepEqual(await get(`/chat-runs/${runId}`),receipt,'A second cold load replays the same failed original run identity');
  const rows=await db.prepare('SELECT id,state,execution_finished_at FROM usage_reservations WHERE id IN (?,?) ORDER BY id').bind(runId,'original-chat-completion').all();assert.equal(rows.results.length,2);assert.ok(rows.results.every(row=>row.state==='reserved'));assert.ok(rows.results.find(row=>row.id===runId).execution_finished_at);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM usage_ledger WHERE resource='model'").first('n'),0);assert.equal(outbound,0);
});
