import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
import { createChatRecoveryControl, runChatRecoveryJourney } from '../worker/chat-recovery-journey.mjs';
import { createResponsesProviderFixture } from '../worker/responses-journey.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
test('original Chat observer loss-repair journey runs unchanged against native Session and edge',{timeout:90000},async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});
  const directory=await mkdtemp(path.join(root,'.temp/native-chat-recovery-')),entry=path.join(directory,'worker.mjs'),fixture=path.join(directory,'fixture.mjs');
  const source=(await readFile(path.join(root,'tests/worker/chat-recovery-shim.mjs'),'utf8'))
    .replaceAll("'../index.js'",JSON.stringify(path.join(root,'apps/worker/src/index.ts')))
    .replace('RustWorker.prototype.fetch.call({ env, ctx: this.ctx }, request)','RustWorker.fetch(request, env, this.ctx)')
    .replace('RustWorker.prototype.scheduled.call({ env: this.env, ctx: this.ctx }, event)','RustWorker.scheduled(event, this.env, this.ctx)');
  await writeFile(fixture,source);
  const fixtureAssets = staticWorkerAssets({ data: true });
  await build({entryPoints:[fixture],outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:*'],plugins: [fixtureAssets.plugin]});
  const assets = await fixtureAssets.modules(directory);
  const encryptionKey=randomBytes(32),control=createChatRecoveryControl(),providers=createResponsesProviderFixture(),deployment=JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
  const mf=new Miniflare(convertV4MiniflareOptions({modulesRoot:directory,modules:[{type:'ESModule',path:entry},...assets],compatibilityDate:'2026-10-23',compatibilityFlags:['enable_request_signal'],resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className])=>[name,{className,useSQLite:true}])),bindings:{ENVIRONMENT:'test',APP_ORIGIN:'https://agents.test',ALLOWED_ORIGIN:'https://agents.test',DATA_ENCRYPTION_KEY:encryptionKey.toString('base64url'),BILLING_MODE:'test',BILLING_PRODUCT_ID:'agents',MODEL_REGISTRY_JSON:'[]',MODEL_PRICING_JSON:'{}',RESOURCE_PRICING_JSON:deployment.env.staging.vars.RESOURCE_PRICING_JSON,RUN_RESOURCE_RESERVATION_MICROUSD:'20000',FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000'},outboundService:async request=>await control.handle(request)??await providers.handle(request)??Response.json({error:'unexpected outbound '+request.url},{status:500})}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of(await readdir(path.join(root,'migrations'))).filter(name=>name.endsWith('.sql')).sort()){
    const parsed=spawnSync(process.env.PYTHON??'python3',['-c','import sys,sqlite3,json\ns: str="";out: list[str]=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  async function request(method,endpoint,body,expected=200,key){
    const reply=await mf.dispatchFetch('https://agents.test'+endpoint,{method,headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const text=await reply.text();assert.equal(reply.status,expected,`${method} ${endpoint}: ${text}`);return text?JSON.parse(text):null;
  }
  await runChatRecoveryJourney({mf,db,encryptionKey,request,providers,chatRecoveryControl:control,diagnostic:value=>t.diagnostic(value)});
});
