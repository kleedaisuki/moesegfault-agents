import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd(), rust = path.resolve(process.env.RUST_WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');
const hasRust = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rust, name)));

test('archived image history hydrates retained final and partial identities only after response authorization', {timeout:90000}, async t => {
  assert.ok(hasRust, 'archived Rust runtime is required for the history oracle');
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/legacy-image-history-')),seed=path.join(directory,'seed.mjs'),native=path.join(directory,'native.mjs');
  const seedAssets=staticWorkerAssets({data:true});
  await build({stdin:{resolveDir:root,contents:`import {writeChunkJson,readChunkJson} from './apps/worker/src/persistence.ts';import {responseView} from './apps/worker/src/response-view.ts';export class Session{constructor(state){this.state=state}async fetch(req){if(req.method==='GET'){return Response.json(await Promise.all(['valid','foreign','unbound','corrupt','missing'].map(name=>readChunkJson(this.state.storage,'response:resp_image_'+name))))}const {state,rows}=await req.json();await writeChunkJson(this.state.storage,'session.v1',state);for(const row of rows){row.events.at(-1).response=responseView({...row,usage:null},'agent');await writeChunkJson(this.state.storage,'response:'+row.id,row);}return Response.json({ok:true})}}export default{fetch(){return new Response('fixture')}}`},outfile:seed,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[seedAssets.plugin]});
  const assets=staticWorkerAssets({data:true});await build({entryPoints:['apps/worker/src/index.ts'],outfile:native,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins:[assets.plugin]});
  const deployment=JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
  const options={name:'legacy-image-history',compatibilityDate:'2026-10-23',resourcePersistencePath:path.join(directory,'state'),durableObjects:{SESSIONS:{className:'Session',useSQLite:true}},d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],ratelimits:Object.fromEntries(['INGRESS','ACCOUNT','MUTATION'].map((name,index)=>[`${name}_RATE_LIMITER`,{namespace_id:`${index+1}`,simple:{limit:1000,period:60}}])),bindings:{ENVIRONMENT:'test',APP_ORIGIN:'https://agents.test',ALLOWED_ORIGIN:'https://agents.test',DATA_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64url'),RESOURCE_PRICING_JSON:deployment.env.staging.vars.RESOURCE_PRICING_JSON,RUN_RESOURCE_RESERVATION_MICROUSD:'20000',FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000'},outboundService(){throw Error('Closed image history must never dispatch providers')}};
  const mf=new Miniflare(convertV4MiniflareOptions({...options,modulesRoot:directory,modules:[{type:'ESModule',path:seed},...await seedAssets.modules(directory)]}));t.after(()=>mf.dispose());
  let db=await mf.getD1Database('DB');
  const sql=(await Promise.all((await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort().map(name=>readFile(path.join(root,'migrations',name),'utf8')))).join('\n');
  const parsed=spawnSync('python3',['-c','import sqlite3,json,sys\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nprint(json.dumps(out))'],{input:sql,encoding:'utf8'});assert.equal(parsed.status,0,parsed.stderr);
  const statements=JSON.parse(parsed.stdout);for(let n=0;n<statements.length;n+=50)await db.batch(statements.slice(n,n+50).map(s=>db.prepare(s)));
  const {createHash}=await import('node:crypto'),hash=value=>createHash('sha256').update(value).digest('hex');
  const {hostedImagePng}=await import('../worker/hosted-image-journey.mjs'),bytes=Buffer.from(hostedImagePng,'base64');
  const at=Date.now(),record={id:'image_history',owner_id:'owner',agent_id:'agent',status:'idle',runtime_profile:'basic1g',created_at_ms:at,last_input_at_ms:at,input_revision:1,workspace_snapshot:null,pinned:{agent_revision:1,model:{provider:'openrouter',model:'test',context_window:10000,max_output_tokens:100},instructions:'',tools:[],skills:[],workspace:false,compaction_percent:80}};
  await db.batch(['owner','other'].flatMap(owner=>[db.prepare('INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES(?,?,?,0,0)').bind(owner,'https://identity.test',owner),db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,100000000,0)').bind(owner)]));
  await db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('agent','owner','fixture','{}',0,0)").run();
  const ns=await mf.getDurableObjectNamespace('SESSIONS'),id=ns.idFromName('owner:'+record.id);
  await db.prepare("INSERT INTO sessions(id,account_id,agent_id,do_id,status,config_snapshot_json,instructions_hash,runtime_profile,created_at,last_input_at) VALUES(?,'owner','agent',?,'active',?,'fixture','basic1g',?,?)").bind(record.id,id.toString(),JSON.stringify(record),at,at).run();
  for(const owner of ['owner','other'])await db.prepare('INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at,last_used_at) VALUES(?,?,?,?,?,?,?)').bind(owner,owner,'fixture',createHash('sha256').update('mag_image_history_'+owner).digest('base64url'),'mag_image',Math.floor(at/1000),Math.floor(at/1000)).run();
  const blob={account_id:'owner',object_key:`owner-blobs/${hash('owner')}/image/${hash(bytes)}/00000000-0000-4000-8000-000000000000`,sha256:hash(bytes),bytes:bytes.length,content_type:'image/png',kind:'image'};
  await db.prepare("INSERT INTO workspace_blobs(object_key,account_id,sha256,format_version,generation,archive_bytes,logical_bytes,entries,status,lease_until_ms,kind,content_type) VALUES(?,'owner',?,0,0,?,?,1,'ready',?,'image','image/png')").bind(blob.object_key,blob.sha256,blob.bytes,blob.bytes,at+86400000).run();
  await (await mf.getR2Bucket('WORKSPACES')).put(blob.object_key,bytes);
  const item={id:'ig_retained',type:'image_generation_call',status:'completed',result:null,output_format:'png',background:'opaque',quality:'high',size:'1024x1024',revised_prompt:null};
  const rows=['valid','foreign','unbound','corrupt','missing'].map(name=>({id:'resp_image_'+name,request:{model:'agent',input:'draw',store:true},created_at:Math.floor(at/1000),completed_at:Math.floor(at/1000),status:'completed',error:null,incomplete_reason:null,output:[item],input_items:[],events:[{type:'response.image_generation_call.partial_image',sequence_number:0,item_id:item.id,partial_image_index:0,partial_image_b64:null},{type:'response.output_item.done',sequence_number:1,output_index:0,item},{type:'response.completed',sequence_number:2,response:{object:'response',id:'resp_image_'+name,status:'completed',output:[item]}}],next_sequence:3,reserved_sequence_end:65552,awaiting_calls:[],stream_item:null,cancel_requested:false,usage:{prompt_tokens:0,completion_tokens:0,cached_tokens:0,total_tokens:0,reported:false},attachments:[],images:[{item_id:item.id,partial_index:null,blob:{...blob,...(name==='foreign'?{account_id:'other'}:{}),...(name==='unbound'?{object_key:blob.object_key.replace('00000000','11111111')}:{})}},{item_id:item.id,partial_index:0,blob}]}));
  for(const row of rows)await db.prepare("INSERT INTO response_routes(id,account_id,session_id,agent_id,request_hash,created_at) VALUES(?,'owner',?,'agent','fixture',?)").bind(row.id,record.id,at).run();
  await ns.get(id).fetch('https://session/seed',{method:'POST',body:JSON.stringify({state:{record,messages:[],journal_count:0},rows})});
  const before=await(await ns.get(id).fetch('https://session/snapshot')).json();
  const versions=[['rust',{modulesRoot:rust,modules:[{type:'ESModule',path:path.join(rust,'worker/shim.mjs')},{type:'ESModule',path:path.join(rust,'index.js')},{type:'CompiledWasm',path:path.join(rust,'index_bg.wasm')}]}],['typescript',{modulesRoot:directory,modules:[{type:'ESModule',path:native},...await assets.modules(directory)]}]];
  const observed={};
  for(const [version,modules]of versions){await mf.setOptions(convertV4MiniflareOptions({...options,...modules}));db=await mf.getD1Database('DB');
    const request=async(name,suffix='',owner='owner')=>{const reply=await mf.dispatchFetch('https://agents.test/v1/responses/resp_image_'+name+suffix,{headers:{Authorization:'Bearer mag_image_history_'+owner}});const text=await reply.text();return{status:reply.status,value:reply.headers.get('Content-Type')?.includes('event-stream')?text.split('\n\n').flatMap(block=>block.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))):JSON.parse(text)}};
    const result={get:await request('valid'),include:await request('valid','?include%5B%5D=message.output_text.logprobs'),sse:await request('valid','?stream=true&include_obfuscation=false'),resume:await request('valid','?stream=true&starting_after=0&include_obfuscation=false'),foreignAccount:await request('valid','','other'),foreign:await request('foreign'),unbound:await request('unbound')};
    for(const name of ['corrupt','missing']){const bucket=await mf.getR2Bucket('WORKSPACES');if(name==='corrupt')await bucket.put(blob.object_key,Buffer.alloc(bytes.length));else await bucket.delete(blob.object_key);result[name]=await request(name);await bucket.put(blob.object_key,bytes);}
    observed[version]=result;
    assert.ok(await db.prepare("SELECT COUNT(*) n FROM resource_observations WHERE account_id='owner' AND resource='r2_operation' AND unit='class_b' AND quantity='1'").first('n')>=7);
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE resource IN ('model','generated_image')").first('n'),0);
    if(version==='rust'){assert.equal(result.get.status,200);assert.equal(result.get.value.output[0].result,hostedImagePng);assert.deepEqual(result.include,result.get);assert.equal(result.sse.value[0].partial_image_b64,hostedImagePng);assert.equal(result.sse.value[1].item.result,hostedImagePng);assert.equal(result.sse.value[2].response.output[0].result,hostedImagePng);assert.equal(result.resume.value.length,2);assert.equal(result.foreignAccount.status,404);for(const name of ['foreign','unbound','corrupt','missing'])assert.notEqual(result[name].status,200,JSON.stringify(result[name]));}
  }
  await (await import('node:fs/promises')).writeFile(path.join(directory,'observed.json'),JSON.stringify(observed,null,2));
  assert.deepEqual(observed.typescript,observed.rust);
  await mf.setOptions(convertV4MiniflareOptions({...options,modulesRoot:directory,modules:[{type:'ESModule',path:seed},...await seedAssets.modules(directory)]}));
  const after=await(await(await mf.getDurableObjectNamespace('SESSIONS')).get((await mf.getDurableObjectNamespace('SESSIONS')).idFromName('owner:'+record.id)).fetch('https://session/snapshot')).json();
  assert.deepEqual(after,before,'observation leaves canonical image/output/event references byte-for-byte unchanged');
});
