import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd();
const digest = value => createHash('sha256').update(value).digest('hex');
const canonical = value => value && typeof value === 'object' ? Array.isArray(value) ? value.map(canonical) : Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;

test('management workspace retry preserves the original operation and retained restore without daemon work', { timeout: 45000 }, async t => {
  await mkdir('.temp/worker-typescript', { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/worker-typescript/workspace-management-'));
  const seed = path.join(directory, 'seed.mjs'), entry = path.join(directory, 'native.mjs');
  await writeFile(seed, `export class Session { constructor(state){this.state=state} async fetch(req){const {data,restore}=await req.json();const bytes=new TextEncoder().encode(JSON.stringify({...data,journal_count:0}));await this.state.storage.put('session.v1:original:0',Array.from(bytes));await this.state.storage.put('session.v1',{generation:'original',chunks:1,bytes:bytes.length});if(restore)await this.state.storage.put(restore.key,restore.value);return Response.json({seeded:true})}}export {Session as Session4G,Session as AuthSession,Session as ConversationState,Session as ModelOperation,Session as FileIngest};export default {fetch(){return new Response('ok')}};`);
  const assets = staticWorkerAssets({ data: true });
  await build({ stdin: { resolveDir: root, contents: `export {Session,Session4G,AuthSession,ConversationState,ModelOperation,FileIngest} from './apps/worker/src/index.ts';export default {fetch(){return new Response('ok')}};` }, outfile: entry, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  let outbound = 0;
  const common = { name:'workspace-management-fixture', modulesRoot:directory, compatibilityDate:'2026-10-23',resourcePersistencePath:path.join(directory,'state'), d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className])=>[name,{className,useSQLite:true}])),bindings:{ENVIRONMENT:'test',DATA_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64url')},outboundService(){outbound++;throw Error('A saved workspace operation must not dispatch provider or daemon work');} };
  const mf = new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:seed}]}));
  t.after(()=>mf.dispose());
  let db=await mf.getD1Database('DB');
  for(const name of(await readdir('migrations')).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  await db.batch([db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('owner','https://identity.test','owner',0,0)"),db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent','owner','Workspace','{}',0,0)")]);
  const at=Date.now(),pinned={agent_revision:1,instructions:'Saved workspace policy',model:{provider:'openrouter',model:'fixture',context_window:10000,max_output_tokens:1000},tools:[],skills:[],workspace:true,compaction_percent:80};
  const cases=[['idle',{}],['closed',{status:'closed'}],['archive',{archive_pending:true}],['preparing',{archive_preparing:true}],['disabled',{workspace:false}]];
  for(const [session,options]of cases){
    const namespace=await mf.getDurableObjectNamespace('SESSIONS'),doId=namespace.idFromName(`owner:${session}`);
    const record={id:session,owner_id:'owner',agent_id:'agent',status:options.status??'idle',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:0,pinned:{...pinned,workspace:options.workspace??true}};
    await db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,created_at,last_input_at,runtime_profile) VALUES(?,'owner','agent',?,'active',?,?,?,?,'basic1g')").bind(session,doId.toString(),JSON.stringify(record),digest(JSON.stringify(canonical(record.pinned))),at,at).run();
    const restored={id:'wsv_saved',object:'workspace.version',name:'Saved',session_id:session,sha256:'a'.repeat(64),format_version:1,generation:1,archive_bytes:100,logical_bytes:20,entries:1,created_at_ms:at};
    await namespace.get(doId).fetch('https://session/seed',{method:'POST',body:JSON.stringify({data:{record,messages:[],pending:[],...options},restore:{key:`workspace:restore-result:${digest('restore-original')}`,value:{restored,safety_version_id:'wsv_safety'}}})});
  }
  await db.prepare("INSERT INTO workspace_versions(id,account_id,session_id,operation_id,name,object_key,sha256,format_version,generation,archive_bytes,logical_bytes,entries,created_at_ms) VALUES('wsv_existing','owner','idle','checkpoint-original','原始检查点','space-versions/retained','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,7,100,20,1,?)").bind(at).run();
  async function request(session,action,body,status=200){const ns=await mf.getDurableObjectNamespace('SESSIONS');const response=await ns.get(ns.idFromName(`owner:${session}`)).fetch(`https://session/workspace/${action}`,{method:'POST',body:JSON.stringify(body)});const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;}
  const rustBuild=path.resolve(process.env.RUST_WORKER_BUILD_DIR??'legacy/crates/agents-worker/build');
  let originalCommit, originalRestore;
  if(existsSync(path.join(rustBuild,'worker/shim.mjs'))){
    const wrapper=path.join(directory,'rust.mjs');
    await writeFile(wrapper,`import {Session as OriginalSession} from ${JSON.stringify(path.relative(directory,path.join(rustBuild,'index.js')))};export {Session4G,AuthSession,ConversationState,ModelOperation,FileIngest} from ${JSON.stringify(path.relative(directory,path.join(rustBuild,'index.js')))};export class Session extends OriginalSession{constructor(state,env){super(new Proxy(state,{get(target,key){if(key==='container')return {running:false};const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}}),env)}}export default {fetch(){return new Response('ok')}};`);
    await mf.setOptions(convertV4MiniflareOptions({...common,modulesRoot:root,modules:[{type:'ESModule',path:wrapper},{type:'ESModule',path:path.join(rustBuild,'index.js')},{type:'CompiledWasm',path:path.join(rustBuild,'index_bg.wasm')}]}));
    originalCommit=await request('idle','commit',{operation_id:'checkpoint-original',name:'原始检查点'});
    originalRestore=await request('idle','restore',{operation_id:'restore-original',version_id:'wsv_saved'});
  }
  await mf.setOptions(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]}));
  db=await mf.getD1Database('DB');
  const commit={operation_id:'checkpoint-original',name:'原始检查点'};
  const [first,again]=await Promise.all([request('idle','commit',commit),request('idle','commit',commit)]);
  assert.deepEqual(again,first);assert.equal(first.id,'wsv_existing');assert.equal(first.operation_id,commit.operation_id);assert.equal(first.name,commit.name);
  if(originalCommit)assert.deepEqual(first,originalCommit,'The retained Rust commit is unchanged after replacing modules');
  const restore={operation_id:'restore-original',version_id:'wsv_saved'};
  const restored=await request('idle','restore',restore);assert.equal(restored.operation_id,restore.operation_id);assert.equal(restored.safety_version_id,'wsv_safety');assert.deepEqual(await request('idle','restore',restore),restored);
  if(originalRestore)assert.deepEqual(restored,originalRestore,'The retained Rust restore result is unchanged after replacing modules');
  for(const [body,code]of[[{},'invalid_operation_id'],[{operation_id:'bad id'},'invalid_operation_id'],[{operation_id:'valid',extra:true},'invalid_request'],[{operation_id:'valid',name:' '},'invalid_tool_arguments'],[{operation_id:'valid',name:'雪'.repeat(34)},'invalid_tool_arguments']])assert.equal((await request('idle','commit',body,400)).error.code,code);
  assert.equal((await request('idle','restore',{operation_id:'valid',version_id:''},400)).error.code,'invalid_tool_arguments');
  assert.equal((await request('idle','commit',{...commit,name:'different'},409)).error.code,'workspace_operation_conflict');
  assert.equal((await request('idle','restore',{...restore,version_id:'different'},409)).error.code,'workspace_operation_conflict');
  assert.equal((await request('closed','commit',commit,409)).error.code,'session_closed');
  for(const session of['archive','preparing'])assert.equal((await request(session,'commit',commit,409)).error.code,'session_busy');
  assert.equal((await request('disabled','commit',commit,404)).error.code,'workspace_disabled');
  assert.equal(await db.prepare('SELECT COUNT(*) FROM workspace_versions').first('COUNT(*)'),1);
  assert.equal(await db.prepare('SELECT COUNT(*) FROM usage_ledger').first('COUNT(*)'),0);
  assert.equal(await db.prepare('SELECT COUNT(*) FROM usage_reservations').first('COUNT(*)'),0);
  assert.equal(outbound,0);
  await mf.dispose();
  const fresh=new Miniflare(convertV4MiniflareOptions({...common,modules:[{type:'ESModule',path:entry},...await assets.modules(directory)]}));
  t.after(()=>fresh.dispose());
  const ns=await fresh.getDurableObjectNamespace('SESSIONS');
  const replay=await ns.get(ns.idFromName('owner:idle')).fetch('https://session/workspace/restore',{method:'POST',body:JSON.stringify(restore)});
  assert.equal(replay.status,200);assert.deepEqual(await replay.json(),restored);assert.equal(outbound,0);
});
