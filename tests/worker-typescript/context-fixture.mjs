import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {nativeWorkerModules} from './bundle.mjs';
import {createNativeSemanticsProvider} from '../worker/native-semantics-journey.mjs';

export async function createContextFixture(t) {
 const root=process.cwd(),entry=path.resolve(process.env.TYPESCRIPT_WORKER_BUNDLE??'.temp/worker-typescript/bundle/index.js');
 const directory=await mkdtemp(path.join(root,'.temp/context-workload-'));
 const deployment=JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
 const encryptionKey=randomBytes(32),providers=createNativeSemanticsProvider(),compactions=[];
 const model={provider:'deepseek',protocol:'responses',model:'deepseek-flash',context_window:131072,max_output_tokens:64};
 const options=convertV4MiniflareOptions({modules:await nativeWorkerModules(entry),modulesRoot:path.dirname(entry),compatibilityDate:'2026-10-23',compatibilityFlags:['enable_request_signal'],resourcePersistencePath:path.join(directory,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className])=>[name,{className,useSQLite:true}])),bindings:{ENVIRONMENT:'test',APP_ORIGIN:'https://agents.test',ALLOWED_ORIGIN:'https://agents.test',DATA_ENCRYPTION_KEY:encryptionKey.toString('base64url'),BILLING_MODE:'test',BILLING_PRODUCT_ID:'agents',MODEL_REGISTRY_JSON:JSON.stringify([model]),MODEL_PRICING_JSON:JSON.stringify({'deepseek/deepseek-flash':{input_microusd_per_million:150000,cached_input_microusd_per_million:3000,output_microusd_per_million:600000,revision:'context-workload-v1'}}),DEEPSEEK_API_KEY:'synthetic-native-large-context',RESOURCE_PRICING_JSON:deployment.env.staging.vars.RESOURCE_PRICING_JSON,RUN_RESOURCE_RESERVATION_MICROUSD:'20000',FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000'},async outboundService(request){
  if(request.url==='https://api.deepseek.com/anthropic/v1/messages'){
   assert.equal(request.headers.get('x-api-key'),'synthetic-native-large-context');
   const body=await request.json();assert.deepEqual(body.thinking,{type:'disabled'});assert.equal(body.tools,undefined);compactions.push(body);
   return Response.json({id:'context-summary',content:[{type:'text',text:'CONTEXT-HISTORICAL-SUMMARY: retain the original goal and prior answer.'}],stop_reason:'end_turn',usage:{input_tokens:100,output_tokens:12,cache_read_input_tokens:0,cache_creation_input_tokens:0}});
  }
  const response=await providers.handle(request);assert.ok(response,`No external call permitted: ${request.url}`);return response;
 }});
 const mf=new Miniflare(options);t.after(()=>mf.dispose());let db=await mf.getD1Database('DB');
 for(const name of(await readdir(path.join(root,'migrations'))).filter(n=>n.endsWith('.sql')).sort()){
  const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:await readFile(path.join(root,'migrations',name),'utf8'),encoding:'utf8'});
  assert.equal(parsed.status,0,parsed.stderr);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
 }
 async function request(method,endpoint,body,expected=200,bearer){
  const response=await mf.dispatchFetch('https://agents.test'+endpoint,{method,headers:{Authorization:`Bearer ${bearer}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();assert.equal(response.status,expected,`${method} ${endpoint}: ${text}`);return JSON.parse(text);
 }
 const context={mf,db,encryptionKey,providers,request,compactions,model,restart:async()=>{await mf.setOptions(options);db=await mf.getD1Database('DB');context.db=db;}};
 return context;
}
