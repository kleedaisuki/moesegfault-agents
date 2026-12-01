import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('native vector allocation clock carries fractions, pins tariffs and recovers paid pending ticks', { timeout: 90000 }, async t => {
  const result = await build({ stdin: { resolveDir: process.cwd(), sourcefile: 'vector-clock-fixture.ts', contents: `
import {allocateVectorClock,closeVectorClock,reconcileVectorClocks,requirePaidVectorStore} from './apps/worker/src/storage/vector-clock.ts';
export default {async fetch(request,env){const a=await request.json(), original=Date.now;Date.now=()=>a.at;try{
 if(a.failCommit){const db=env.DB;env={...env,DB:new Proxy(db,{get(target,key){if(key!=='prepare'){const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}return(sql)=>{const wrap=statement=>new Proxy(statement,{get(t,k){if(k==='bind')return(...args)=>wrap(t.bind(...args));if(k==='run'&&sql.startsWith('UPDATE file_search_storage_clocks SET billed_through_ms='))return()=>Promise.reject(new Error('fixture_pending_commit'));const value=Reflect.get(t,k);return typeof value==='function'?value.bind(t):value;}});return wrap(target.prepare(sql));};}})};}
 if(a.op==='allocate')await allocateVectorClock(env,a.owner||'owner',a.store||'store',a.file||'file',a.generation||'g',a.chunks||2,a.dimensions||3,a.lease||'lease');
 if(a.op==='close')await closeVectorClock(env,a.owner||'owner',a.store||'store',a.file||'file',a.generation||'g');
 if(a.op==='run')await reconcileVectorClocks(env);
 if(a.op==='require')await requirePaidVectorStore(env,a.owner||'owner',a.store||'store');
 return Response.json({ok:true});}catch(error){return Response.json({code:error.code||error.message},{status:error.status||500});}finally{Date.now=original;}}};` }, bundle: true, format: 'esm', write: false, external: ['cloudflare:*'] });
  const pricing = { version: 'vector-fixture', tariffs: [{ resource: 'worker', unit: 'allocated_vector_dimension_ms', microusd_numerator: 1, quantity_denominator: 1000, price_version: 'vector-fixture' }] };
  const mf = new Miniflare(convertV4MiniflareOptions({ script: result.outputFiles[0].text, modules: true, compatibilityDate: '2026-10-23', d1Databases: ['DB'], bindings: { RESOURCE_PRICING_JSON: JSON.stringify(pricing) } }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    const parsed = spawnSync('python3', ['-c', 'import sys,sqlite3,json\ns: str=""; out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip(),s\nprint(json.dumps(out))'], { input: await readFile(`migrations/${name}`, 'utf8'), encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr);
    await db.batch(JSON.parse(parsed.stdout).map(sql => db.prepare(sql)));
  }
  const at = 1000000;
  await db.batch([
    db.prepare("INSERT INTO accounts VALUES('owner','fixture','owner',0,0)"),
    db.prepare("INSERT INTO usage_accounts(account_id,budget_microusd,updated_at) VALUES('owner',1000,0)"),
    db.prepare("INSERT INTO spaces(id,account_id,created_at_ms,updated_at_ms) VALUES('space','owner',0,0)"),
    db.prepare("INSERT INTO space_files(id,account_id,space_id,filename,purpose,content_type,object_key,bytes,sha256,status,reservation_id,created_at_ms,updated_at_ms,recovery_at_ms) VALUES('file','owner','space','note.txt','user_data','text/plain','file',1,?,'processed','upload',0,0,0)").bind('0'.repeat(64)),
    db.prepare("INSERT INTO vector_stores(id,account_id,created_at,last_active_at) VALUES('store','owner',0,0)"),
    db.prepare("INSERT INTO vector_store_files(vector_store_id,file_id,account_id,file_sha256,status,created_at,updated_at,generation,lease_id,lease_until,source_staged,chunk_count) VALUES('store','file','owner',?,'in_progress',0,0,'g','lease',?,1,2)").bind('0'.repeat(64), at + 100000),
  ]);
  const request = async (body, expected = 200) => {
    const response = await mf.dispatchFetch('https://fixture/', { method: 'POST', body: JSON.stringify({ at, ...body }) });
    const value = await response.json(); assert.equal(response.status, expected, JSON.stringify(value)); return value;
  };
  const clock = () => db.prepare("SELECT * FROM file_search_storage_clocks WHERE vector_store_id='store' AND generation='g'").first();
  const spent = () => db.prepare("SELECT CAST(spent_microusd AS TEXT) FROM usage_accounts WHERE account_id='owner'").first('CAST(spent_microusd AS TEXT)');
  await request({ op: 'allocate', lease: 'wrong' }); assert.equal(await clock(), null, 'Lost ingestion lease cannot start a capacity clock');
  await request({ op: 'allocate' });
  assert.equal((await clock()).dimensions, 6);
  const originalPricing = (await clock()).pricing_json;
  for (let tick = 1; tick <= 100; tick++) {
    await db.prepare("UPDATE file_search_storage_clocks SET next_due_ms=0 WHERE vector_store_id='store'").run();
    await request({ op: 'run', at: at + tick });
  }
  assert.equal((await clock()).carry_dimension_ms, '600');
  assert.equal(await spent(), '0', 'Frequent maintenance must not round every fractional interval up');
  await request({ op: 'close', at: at + 100 });
  await request({ op: 'run', at: at + 100, failCommit: true });
  const pending = await clock(); assert.equal(pending.debt, 1); assert.ok(pending.pending_json);
  assert.equal(await spent(), '1');
  await request({ op: 'require' }, 402);
  await db.prepare("UPDATE file_search_storage_clocks SET next_due_ms=0 WHERE vector_store_id='store'").run();
  await request({ op: 'run', at: at + 101 });
  assert.equal((await clock()).finalized, 1); assert.equal((await clock()).carry_dimension_ms, '0'); assert.equal((await clock()).pending_json, null);
  assert.equal((await clock()).pricing_json, originalPricing);
  assert.equal(await spent(), '1', 'A retained paid pending tick settles once even after its clock publication fails');
  await request({ op: 'require' });
  await request({ op: 'run', at: at + 10000 }); assert.equal(await spent(), '1');
  const rows = await db.prepare("SELECT CAST(quantity AS TEXT) AS quantity,CAST(amount_microusd AS TEXT) AS amount,price_version FROM usage_ledger WHERE resource='worker' AND unit='allocated_vector_dimension_ms'").all();
  assert.deepEqual(rows.results, [{ quantity: '600', amount: '1', price_version: 'vector-fixture' }]);

  const max = '9223372036854775807';
  const largePrice = `{"version":"large","tariffs":[{"resource":"worker","unit":"allocated_vector_dimension_ms","microusd_numerator":1,"quantity_denominator":${max},"price_version":"large"}]}`;
  await db.prepare("INSERT INTO file_search_storage_clocks(id,account_id,vector_store_id,file_id,generation,dimensions,pricing_json,created_at_ms,billed_through_ms,next_due_ms,removed_at_ms) VALUES('large','owner','large','large','large',CAST(? AS INTEGER),?,0,0,0,2)").bind(max, largePrice).run();
  await request({ op: 'run', at: 2 });
  let large = await db.prepare("SELECT CAST(billed_through_ms AS TEXT) AS through,finalized FROM file_search_storage_clocks WHERE id='large'").first();
  assert.deepEqual(large, { through: '1', finalized: 0 });
  await request({ op: 'run', at: 2 });
  large = await db.prepare("SELECT CAST(billed_through_ms AS TEXT) AS through,finalized FROM file_search_storage_clocks WHERE id='large'").first();
  assert.deepEqual(large, { through: '2', finalized: 1 });
  const largeRows = await db.prepare("SELECT CAST(quantity AS TEXT) AS quantity,CAST(amount_microusd AS TEXT) AS amount FROM usage_ledger WHERE price_version='large' ORDER BY id").all();
  assert.deepEqual(largeRows.results, [{ quantity: max, amount: '1' }, { quantity: max, amount: '1' }]);
});
