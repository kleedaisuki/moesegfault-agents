import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('native bounded ingestion funding quotes effects, freezes paid identities and retains unknown holds', {timeout:30000}, async t => {
  const built = await build({stdin:{resolveDir:process.cwd(),sourcefile:'file-funding-fixture.ts',contents:`
import {fundFileOperation,settleFileFunding,settleFileUpsert} from './apps/worker/src/storage/file-funding.ts';
import {requireResource,recordResource,finishRun} from './apps/worker/src/billing.ts';
export default {async fetch(request,env){const a=await request.json(),original=Date.now;Date.now=()=>a.at;try{
 if(a.pricing)env={...env,RESOURCE_PRICING_JSON:a.pricing};
 const key={owner:a.owner||'owner',store:a.store||'store',file:a.file||'file',generation:a.generation||'g'};
 if(a.op==='fund'||a.op==='fundedCall'){const allocation=a.allocation?{...a.allocation,quantity:BigInt(a.allocation.quantity),calls:BigInt(a.allocation.calls)}:undefined;const hold=await fundFileOperation(env,key,a.operation,allocation,a.lease,BigInt(a.overhead||0));if(a.op==='fundedCall')await fetch('https://provider.fixture/embedding');return Response.json(hold);}
 if(a.op==='require')await requireResource(env,a.hold,a.event||'provider',a.resource||'worker',a.unit||'embedding_input_bytes');
 if(a.op==='record')await recordResource(env,a.hold,a.event||'provider',a.resource||'worker',a.unit||'embedding_input_bytes',BigInt(a.quantity));
 if(a.op==='finish')await finishRun(env,a.hold);
 if(a.op==='settle')await settleFileFunding(env);
 if(a.op==='upsert')await settleFileUpsert(env,key,a.id,{resource:'worker',unit:'written_dimensions'},BigInt(a.quantity));
 return Response.json({ok:true});}catch(error){return Response.json({code:error.code||error.message},{status:error.status||500});}finally{Date.now=original;}}};`},bundle:true,format:'esm',write:false,external:['cloudflare:*']});
  const pricing={version:'funding-v1',tariffs:[
    {resource:'worker',unit:'embedding_input_bytes',microusd_numerator:1,quantity_denominator:64,price_version:'funding-v1'},
    {resource:'worker',unit:'written_dimensions',microusd_numerator:1,quantity_denominator:100,price_version:'funding-v1'},
    {resource:'worker',unit:'queried_dimensions',microusd_numerator:3,quantity_denominator:100,price_version:'funding-v1'},
    {resource:'durable_object',unit:'wall_ms',microusd_numerator:1,quantity_denominator:500,price_version:'funding-v1'},
    {resource:'d1',unit:'rows_read',microusd_numerator:1,quantity_denominator:1000,price_version:'funding-v1'},
    {resource:'d1',unit:'rows_written',microusd_numerator:1,quantity_denominator:1,price_version:'funding-v1'},
  ]};
  let calls=0;
  const mf=new Miniflare(convertV4MiniflareOptions({script:built.outputFiles[0].text,modules:true,compatibilityDate:'2026-10-23',d1Databases:['DB'],bindings:{RESOURCE_PRICING_JSON:JSON.stringify(pricing),RUN_RESOURCE_RESERVATION_MICROUSD:'20000'},outboundService:()=>{calls++;return Response.json({ok:true});}}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'),at=1000000;
  for(const name of(await readdir('migrations')).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns: str=""; out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))'],{input:await readFile(`migrations/${name}`,'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  async function seed(owner,budget){await db.batch([
    db.prepare('INSERT INTO accounts VALUES(?,\'fixture\',?,0,0)').bind(owner,owner),
    db.prepare('INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES(?,?,0)').bind(owner,budget),
    db.prepare('INSERT INTO spaces(id,account_id,created_at_ms,updated_at_ms) VALUES(?,?,0,0)').bind(`space-${owner}`,owner),
    db.prepare("INSERT INTO space_files(id,account_id,space_id,filename,purpose,content_type,object_key,bytes,sha256,status,reservation_id,created_at_ms,updated_at_ms,recovery_at_ms) VALUES(?,?,?,'large.txt','user_data','text/plain',?,16777216,?,'processed',?,0,0,0)").bind(`file-${owner}`,owner,`space-${owner}`,`blob-${owner}`,'0'.repeat(64),`upload-${owner}`),
    db.prepare('INSERT INTO vector_stores(id,account_id,created_at,last_active_at) VALUES(?,?,0,0)').bind(`store-${owner}`,owner),
    db.prepare("INSERT INTO vector_store_files(vector_store_id,file_id,account_id,file_sha256,status,created_at,updated_at,generation,lease_id,lease_until,source_staged,chunk_count) VALUES(?,?,?,?,'in_progress',0,0,'g','lease',?,1,2)").bind(`store-${owner}`,`file-${owner}`,owner,'0'.repeat(64),at+1000000),
  ]);}
  await seed('owner',1000000);await seed('poor',100);
  const request=async(body,expected=200)=>{const owner=body.owner||'owner',response=await mf.dispatchFetch('https://fixture/',{method:'POST',body:JSON.stringify({at,store:`store-${owner}`,file:`file-${owner}`,...body})}),value=await response.json();assert.equal(response.status,expected,JSON.stringify(value));return value;};
  const status=async id=>db.prepare('SELECT state,CAST(reserved_microusd AS TEXT) AS reserved,CAST(settled_microusd AS TEXT) AS settled FROM usage_reservations WHERE id=?').bind(id).first();
  const allocation={resource:'worker',unit:'embedding_input_bytes',quantity:16777216,calls:1};
  const large=await request({op:'fundedCall',operation:'embed:0:32',allocation,lease:'lease'});
  assert.equal(large.reservedMicrousd,'262144','Large bounded provider effects get their own exact quote rather than a blanket20K hold');assert.equal(calls,1);
  await request({op:'require',hold:large});await request({op:'record',hold:large,quantity:16777216});await request({op:'finish',hold:large});
  const changed={...pricing,version:'funding-v2',tariffs:pricing.tariffs.map(tariff=>({...tariff,price_version:'funding-v2',microusd_numerator:100}))};
  const replay=await request({op:'fund',operation:'embed:0:32',allocation,lease:'lease',pricing:JSON.stringify(changed)});
  assert.deepEqual(replay,large,'Paid identities retain their exact original tariff and quote after deployment changes');
  await request({op:'fund',operation:'embed:0:32',allocation:{...allocation,quantity:1},lease:'lease'},409);
  assert.deepEqual(await status(large.id),{state:'settled',reserved:'262144',settled:'262144'});

  const visibility=await request({op:'fund',operation:'visibility:0:32:lease',allocation:{resource:'worker',unit:'queried_dimensions',quantity:1001,calls:2},lease:'lease'});
  assert.equal(visibility.reservedMicrousd,'62','Independent platform calls round separately, then sum');
  assert.equal(JSON.parse(visibility.resourcePricingJson).tariffs.length,1,'Provider batches pin only their actual allocation tariff');
  await request({op:'require',hold:visibility,event:'provider:0',unit:'queried_dimensions'});await request({op:'require',hold:visibility,event:'provider:1',unit:'queried_dimensions'});
  await request({op:'record',hold:visibility,event:'provider:0',unit:'queried_dimensions',quantity:1001});await request({op:'settle',at:at+500000});
  assert.equal((await status(visibility.id)).state,'reserved','An unknown second call retains only its own paid hold');
  await request({op:'record',hold:visibility,event:'provider:1',unit:'queried_dimensions',quantity:1001});await request({op:'settle'});
  assert.equal((await status(visibility.id)).settled,'62');

  const poor=await request({op:'fundedCall',owner:'poor',operation:'embed:0:32',allocation,lease:'lease',overhead:20000},402);
  assert.equal(poor.code,'file_search_budget_required');assert.equal(calls,1,'Insufficient resource funding never dispatches provider work');
  let membership=await db.prepare("SELECT funding_blocked,funding_required_microusd,lease_id,last_error_json FROM vector_store_files WHERE account_id='poor'").first();
  assert.equal(membership.funding_blocked,1);assert.equal(membership.funding_required_microusd,282144);assert.equal(membership.lease_id,null);
  const poorPlan=await db.prepare("SELECT id,pricing_json FROM file_search_funding WHERE account_id='poor'").first();assert.ok(poorPlan);
  await db.batch([db.prepare("UPDATE usage_accounts SET budget_microusd=1000000 WHERE account_id='poor'"),db.prepare("UPDATE vector_store_files SET funding_blocked=0,funding_required_microusd=0,lease_id='lease',lease_until=2000000 WHERE account_id='poor'")]);
  const resumed=await request({op:'fund',owner:'poor',operation:'embed:0:32',allocation,lease:'lease',pricing:JSON.stringify(changed)});
  assert.equal(resumed.id,poorPlan.id);assert.equal(resumed.resourcePricingJson,poorPlan.pricing_json);assert.equal(resumed.reservedMicrousd,'262144');

  const idle=await request({op:'fund',operation:'turn:unused'});await request({op:'settle',at:at+120001});assert.equal((await status(idle.id)).state,'released');
  const unknown=await request({op:'fund',operation:'upsert:0:2',allocation:{resource:'worker',unit:'written_dimensions',quantity:2048,calls:1},lease:'lease'});
  await request({op:'require',hold:unknown,unit:'written_dimensions'});await request({op:'settle',at:at+500000});assert.equal((await status(unknown.id)).state,'reserved');
  await request({op:'upsert',id:unknown.id,quantity:2048});assert.equal((await status(unknown.id)).settled,'21');
  await request({op:'upsert',id:unknown.id,quantity:2048});assert.equal((await status(unknown.id)).settled,'21');
  const stages=await request({op:'fund',operation:'stage:0:32',lease:'lease'});assert.ok(JSON.parse(stages.resourcePricingJson).tariffs.every(tariff=>tariff.resource==='d1'));
});
