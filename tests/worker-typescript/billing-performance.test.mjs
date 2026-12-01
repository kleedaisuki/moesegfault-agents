import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

const worker=`import{ensureAllowance,reserveAccountResources,meteredDatabase,finishRun,requireResource,recordResource}from'./apps/worker/src/billing.ts';
export default{async fetch(req,environment){let calls=0,sqls=0;const originals=new WeakMap();
const statement=native=>{const proxy=new Proxy(native,{get(t,p){if(p==='bind')return(...args)=>statement(t.bind(...args));if(['first','all','run','raw'].includes(p))return(...args)=>{calls++;sqls++;return t[p](...args)};const v=Reflect.get(t,p,t);return typeof v==='function'?v.bind(t):v}});originals.set(proxy,native);return proxy};
const db=new Proxy(environment.DB,{get(t,p){if(p==='prepare')return sql=>statement(t.prepare(sql));if(p==='batch')return ss=>{calls++;sqls+=ss.length;return t.batch(ss.map(s=>originals.get(s)||s))};const v=Reflect.get(t,p,t);return typeof v==='function'?v.bind(t):v}});
const env={...environment,DB:db};let sequence=0;await ensureAllowance(env,'owner');const hold=await reserveAccountResources(env,'owner','bench-'+crypto.randomUUID());const measured=meteredDatabase(env,hold,'benchmark');
const select=environment.SCALAR?async()=>{const event='scalar:'+sequence++;await requireResource(env,hold,event+':read','d1','rows_read');await requireResource(env,hold,event+':write','d1','rows_written');const result=await db.prepare('SELECT id FROM accounts WHERE id=?').bind('owner').all();await recordResource(env,hold,event+':read','d1','rows_read',result.meta.rows_read);await recordResource(env,hold,event+':write','d1','rows_written',result.meta.rows_written);return result.results[0]}:()=>measured.prepare('SELECT id FROM accounts WHERE id=?').bind('owner').first();
for(let i=0;i<3;i++)await select();calls=0;sqls=0;const started=Date.now();for(let i=0;i<20;i++)await select();
const result={queries:20,d1_round_trips:calls,sql_statements:sqls,duration_ms:Date.now()-started};await finishRun(env,hold);return Response.json(result)}}`;

async function measure(source,scalar=false) {
  const bundle=await build({stdin:{contents:worker,resolveDir:process.cwd(),sourcefile:'billing-benchmark.ts'},bundle:true,format:'esm',write:false,plugins:source?[{name:'billing-baseline',setup(builder){builder.onLoad({filter:/billing\.ts$/},args=>({contents:source,loader:'ts',resolveDir:dirname(args.path)}))}}]:[]});
  const mf=new Miniflare(convertV4MiniflareOptions({script:bundle.outputFiles[0].text,modules:true,compatibilityDate:'2026-10-23',d1Databases:['DB'],bindings:{SCALAR:scalar,FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000',RUN_RESOURCE_RESERVATION_MICROUSD:'20000',RESOURCE_PRICING_JSON:JSON.stringify({version:'bench',tariffs:[{resource:'d1',unit:'rows_read',microusd_numerator:1,quantity_denominator:1000,price_version:'bench'},{resource:'d1',unit:'rows_written',microusd_numerator:1,quantity_denominator:1,price_version:'bench'}]})}}));
  try {
    const db=await mf.getD1Database('DB');
    for(const name of(await readdir('migrations')).filter(n=>n.endsWith('.sql')).sort()){
      const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns: str="";o: list[str]=[]\nfor l in sys.stdin:\n s+=l\n if sqlite3.complete_statement(s):o.append(s);s=""\nprint(json.dumps(o))'],{input:await readFile('migrations/'+name,'utf8'),encoding:'utf8'});assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(s=>db.prepare(s)));
    }
    await db.prepare("INSERT INTO accounts VALUES('owner','fixture','owner',0,0)").run();
    const response=await mf.dispatchFetch('http://test');assert.equal(response.status,200,await response.clone().text());
    const measured=await response.json();
    const observed=(await db.prepare("SELECT unit,SUM(CAST(quantity AS INTEGER)) AS quantity FROM resource_observations WHERE resource='d1' AND status='observed' GROUP BY unit ORDER BY unit").all()).results;
    const ledger=(await db.prepare("SELECT unit,SUM(quantity) AS quantity FROM usage_ledger WHERE resource='d1' GROUP BY unit ORDER BY unit").all()).results;
    assert.deepEqual(ledger,observed);
    assert.equal((await db.prepare("SELECT count(*) n FROM usage_reservations WHERE state='reserved'").first()).n,0);
    return {...measured,observed};
  } finally { await mf.dispose(); }
}

test('measured D1 metadata accounting preserves original three-round-trip query budget',{timeout:60000},async()=>{
  const before=process.env.MAGENTS_BILLING_BASELINE?await measure(await readFile(process.env.MAGENTS_BILLING_BASELINE,'utf8')):process.env.MAGENTS_BILLING_COMPARE_SCALAR==='1'?await measure(undefined,true):undefined;
  const after=await measure();
  assert.equal(after.d1_round_trips,after.queries*3);
  assert.equal(after.sql_statements,after.queries*11);
  if(before)assert.deepEqual(before.observed,after.observed);
  const report={node:process.version,runtime:'Miniflare',warmup_queries:3,before,after};
  if(process.env.MAGENTS_BILLING_BENCHMARK_OUTPUT)await writeFile(process.env.MAGENTS_BILLING_BENCHMARK_OUTPUT,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
});
