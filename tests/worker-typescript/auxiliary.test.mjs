import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';
import { createAuxiliaryProviderFixture, runAuxiliaryJourney } from '../worker/auxiliary-journey.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const hash = value => createHash('sha256').update(value).digest('base64url');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const operationId = (owner, key) => `cmp_${sha(Buffer.concat([Buffer.from('account-compact-v1\0'), Buffer.from(BigInt(Buffer.byteLength(owner)).toString(16).padStart(16,'0'),'hex'), Buffer.from(owner), Buffer.from(key)]))}`;

test('standalone auxiliary count and compaction preserve replay, legacy receipts and paid-dispatch fences', {timeout:90000}, async t => {
  const temporary = await mkdtemp(path.join(root,'.temp/auxiliary-native-'));
  const entry = path.join(temporary,'worker.mjs');
  const fixtureAssets = staticWorkerAssets();
  await build({entryPoints:[path.join(root,'tests/worker-typescript/auxiliary-fixture.ts')],outfile:entry,bundle:true,format:'esm',platform:'browser',external:['cloudflare:workers'],loader:{'.gz':'binary'},plugins: [fixtureAssets.plugin]});
  const deployment = JSON.parse(await readFile(path.join(root,'wrangler.jsonc'),'utf8'));
  const encryptionKey = randomBytes(32), apiKey = 'mag_auxiliary_native_synthetic';
  const model = {provider:'byok',credential_id:'cred_auxiliary',protocol:'responses',model:'fixture-native-model',context_window:8192,max_output_tokens:64};
  const pinned = {agent_revision:1,model,instructions:'Pinned policy 雪.',tools:[{name:'time'}],skills:[],compaction_percent:80,workspace:false,prompt_layout:'append_only_v1'};
  const counts = [], calls = [], deepseekCompactions = [], broadProvider=createAuxiliaryProviderFixture();
  const mcp={discover:0,list:0,calls:0};
  let mode = 'normal', release, paused;
  const mf = new Miniflare(convertV4MiniflareOptions({modules: [{ type: 'ESModule', path: entry }, ...await fixtureAssets.modules(temporary)],modulesRoot:temporary,compatibilityDate:'2026-10-23',resourcePersistencePath:path.join(temporary,'storage'),d1Databases:['DB'],r2Buckets:['WORKSPACES','CONVERSATIONS','DIAGNOSTICS'],durableObjects:Object.fromEntries([['SESSIONS','Session'],['SESSION_4G','Session4G'],['AUTH_SESSIONS','AuthSession'],['CONVERSATION_STATE','ConversationState'],['MODEL_OPERATIONS','ModelOperation'],['FILE_INGEST','FileIngest']].map(([name,className])=>[name,{className,useSQLite:true}])),bindings:{ENVIRONMENT:'test',HOSTED_TOOL_RUNTIMES:'mcp,web_search,code_interpreter,image_generation,file_search,tool_search,programmatic_tool_calling',FILE_SEARCH_PROFILE_JSON:deployment.env.staging.vars.FILE_SEARCH_PROFILE_JSON,AI:'must-not-embed-during-count',VECTORIZE:'must-not-query-during-count',DEEPSEEK_API_KEY:'synthetic-deepseek-never-sent',MODEL_PRICING_JSON:JSON.stringify({'deepseek/deepseek-flash':{input_microusd_per_million:300000,cached_input_microusd_per_million:6000,output_microusd_per_million:1200000,revision:'auxiliary-fixture'}}),APP_ORIGIN:'https://agents.test',ALLOWED_ORIGIN:'https://agents.test',DATA_ENCRYPTION_KEY:encryptionKey.toString('base64url'),RESOURCE_PRICING_JSON:deployment.env.staging.vars.RESOURCE_PRICING_JSON,FREE_GRANT_BUDGET_MICROUSD_PER_DAY:'100000000',RUN_RESOURCE_RESERVATION_MICROUSD:'20000'},outboundService:async req=>{
    if(req.url==='https://mcp.example.com/mcp'){
      assert.equal(req.headers.get('Authorization'),'Bearer synthetic-mcp-readonly');const body=await req.json();
      if(body.method==='server/discover'){mcp.discover++;return Response.json({jsonrpc:'2.0',id:body.id,result:{resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{}},ttlMs:60000,cacheScope:'private'}});}
      if(body.method==='tools/list'){mcp.list++;return Response.json({jsonrpc:'2.0',id:body.id,result:{tools:[{name:'lookup',description:'Read fixture evidence',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false}}]}});}
      mcp.calls++;throw new Error('Counting/discovery never invokes an MCP tool');
    }
    if(req.url==='https://api.deepseek.com/anthropic/v1/messages'){
      const input=await req.json();assert.equal(req.headers.get('x-api-key'),'synthetic-deepseek-never-sent');assert.equal(req.headers.get('Authorization'),null);assert.deepEqual(input.thinking,{type:'disabled'});assert.equal(input.tools,undefined);deepseekCompactions.push(input);
      return Response.json({id:'deepseek-summary',content:[{type:'text',text:'Purpose-specific DeepSeek summary 雪.'}],stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:3,cache_read_input_tokens:2,cache_creation_input_tokens:0}});
    }
    if(req.headers.get('Authorization')==='Bearer synthetic-auxiliary-owned-key')return broadProvider.handle(req);
    const input = await req.json();
    assert.equal(req.headers.get('Authorization'),'Bearer synthetic-aux-key');
    if(req.url==='https://auxiliary-provider.example.com/v1/responses/input_tokens'){
      counts.push(input);
      if(mode==='redirect')return new Response(null,{status:302,headers:{Location:'https://redirect.example.com/steal'}});
      return Response.json({object:'response.input_tokens',input_tokens:42});
    }
    assert.equal(req.url,'https://auxiliary-provider.example.com/v1/responses');
    calls.push(input);
    if(paused)await paused;
    if(mode==='unknown')throw new Error('Synthetic transport disconnect after dispatch');
    const response={id:`upstream-${calls.length}`,status:mode==='incomplete'?'incomplete':'completed',output:[{id:'msg_fixture',type:'message',role:'assistant',content:[{type:'output_text',text:'Preserved goal and evidence 雪.'}]}],usage:{input_tokens:12,output_tokens:3,total_tokens:15,input_tokens_details:{cached_tokens:2,...(mode==='missing-detail'?{}:{cache_write_tokens:0})},output_tokens_details:{reasoning_tokens:1}}};
    return new Response(`event: response.${response.status}\ndata: ${JSON.stringify({type:`response.${response.status}`,response})}\n\n`,{headers:{'Content-Type':'text/event-stream'}});
  }}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of(await readdir(path.join(root,'migrations'))).filter(n=>n.endsWith('.sql')).sort()){
    const source=await readFile(path.join(root,'migrations',name),'utf8');
    const parsed=spawnSync('python3',['-c','import sys,sqlite3,json\ns="";out=[]\nfor line in sys.stdin:\n s+=line\n if sqlite3.complete_statement(s):out.append(s);s=""\nassert not s.strip()\nprint(json.dumps(out))'],{input:source,encoding:'utf8'});
    assert.equal(parsed.status,0);await db.batch(JSON.parse(parsed.stdout).map(sql=>db.prepare(sql)));
  }
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',encryptionKey,nonce);cipher.setAAD(Buffer.from('byok:owner:cred_auxiliary'));
  const secret=Buffer.concat([Buffer.from([1]),nonce,cipher.update(Buffer.from('synthetic-aux-key')),cipher.final(),cipher.getAuthTag()]).toString('base64url');
  await db.batch([
    db.prepare("INSERT INTO accounts(id,issuer,subject,created_at,updated_at) VALUES('owner','https://identity.test','auxiliary',0,0)"),
    db.prepare("INSERT INTO usage_accounts(account_id,updated_at) VALUES('owner',0)"),
    db.prepare("INSERT INTO api_keys(id,account_id,name,key_hash,key_prefix,created_at) VALUES('key','owner','auxiliary',?,'mag_aux',0)").bind(hash(apiKey)),
    db.prepare("INSERT INTO provider_keys(id,account_id,provider,protocol,base_url,name,key_encrypted,created_at,updated_at) VALUES('cred_auxiliary','owner','cred_auxiliary','openai','https://auxiliary-provider.example.com/v1','Auxiliary',?,0,0)").bind(secret),
    db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('aux_agent','owner','Auxiliary',?,0,0)").bind(JSON.stringify({id:'aux_agent',owner_id:'owner',revision:1,name:'Auxiliary',model,instructions:pinned.instructions,tools:['time'],skills:[],compaction_percent:80,workspace:false,created_at_ms:0,updated_at_ms:0})),
  ]);
  async function request(endpoint,body,key,expected=200){const response=await mf.dispatchFetch(`https://agents.test/v1/responses/${endpoint}`,{method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body)});const result=await response.json();assert.equal(response.status,expected,JSON.stringify(result));return result;}
  const body={model:'aux_agent',input:[{role:'user',content:[{type:'input_file',filename:'notes.txt',file_data:Buffer.from('Count and preserve 雪.').toString('base64')}]}],instructions:'One-response scope.',tools:[{type:'function',name:'client_calculate',parameters:{type:'object',properties:{}}}]};
  await t.test('read-only exact count resolves attachments and includes pinned plus per-call instructions and tools',async()=>{
    assert.deepEqual(await request('input_tokens',body),{object:'response.input_tokens',input_tokens:42});
    const rendered=JSON.stringify(counts[0]);for(const value of['Pinned policy 雪.','One-response scope.','Count and preserve 雪.','time','client_calculate'])assert.ok(rendered.includes(value),value);
    assert.equal(calls.length,0);assert.equal(await db.prepare('SELECT count(*) n FROM sessions').first('n'),0);assert.equal(await db.prepare('SELECT count(*) n FROM space_files').first('n'),0);
    mode='redirect';const rejected=await request('input_tokens',body,undefined,422);assert.equal(rejected.error.code,'token_count_provider_error');mode='normal';
  });
  await t.test('DeepSeek native exact counting executes locally without provider I/O or a Session',async()=>{
    const deepseek={id:'deepseek_agent',owner_id:'owner',revision:1,name:'DeepSeek',model:{provider:'deepseek',protocol:'responses',model:'deepseek-flash',context_window:1000000,max_output_tokens:512},instructions:'Pinned DeepSeek policy',tools:['time'],skills:[],compaction_percent:80,workspace:false,created_at_ms:0,updated_at_ms:0};
    await db.prepare("INSERT INTO agents(id,account_id,name,config_json,created_at,updated_at) VALUES('deepseek_agent','owner','DeepSeek',?,0,0)").bind(JSON.stringify(deepseek)).run();
    const before=counts.length,input={model:deepseek.id,input:'Count exact text 雪.',instructions:'Current instruction'};
    const first=await request('input_tokens',input),second=await request('input_tokens',input);
    assert.equal(first.object,'response.input_tokens');assert.ok(Number.isSafeInteger(first.input_tokens)&&first.input_tokens>0);assert.deepEqual(second,first);assert.equal(counts.length,before);assert.equal(calls.length,0);assert.equal(await db.prepare('SELECT count(*) n FROM sessions').first('n'),0);
  });
  let compacted;
  const compact={model:'aux_agent',input:'Keep the user goal 雪.',instructions:'Concise summary guidance.'};
  await t.test('concurrent same-key compact dispatches once and replay remains exact after funding settlement',async()=>{
    paused=new Promise(resolve=>{release=resolve;});
    const first=request('compact',compact,'same-key');
    while(!calls.length)await new Promise(resolve=>setTimeout(resolve,10));
    const second=request('compact',compact,'same-key');release();paused=undefined;
    [compacted]=await Promise.all([first,second]);
    assert.deepEqual(await second,compacted);assert.deepEqual(await request('compact',compact,'same-key'),compacted);assert.equal(calls.length,1);
    assert.equal(compacted.output.at(-1).type,'compaction');assert.match(compacted.output.at(-1).encrypted_content,/^mcmp1\./);
    await request('compact',{...compact,input:'Changed'},'same-key',409);assert.equal(calls.length,1);
    await request('input_tokens',{model:'aux_agent',input:[...compacted.output,{role:'user',content:'Continue'}]});assert.ok(JSON.stringify(counts.at(-1)).includes('Preserved goal and evidence 雪.'));assert.ok(!JSON.stringify(counts.at(-1)).includes('Concise summary guidance.'));
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE resource='model'").first('n'),1);assert.equal(await db.prepare("SELECT reserved_microusd FROM usage_accounts WHERE account_id='owner'").first('reserved_microusd'),0);
  });
  await t.test('unsupported usage details settle known inference once and never repeat the paid dispatch',async()=>{
    mode='missing-detail';const before=calls.length;const result=await request('compact',compact,'missing-detail',503);assert.equal(result.error.code,'provider_unsupported_usage_detail');await request('compact',compact,'missing-detail',503);assert.equal(calls.length,before+1);mode='normal';assert.equal(await db.prepare("SELECT reserved_microusd FROM usage_accounts WHERE account_id='owner'").first('reserved_microusd'),0);
  });
  const ns=await mf.getDurableObjectNamespace('MODEL_OPERATIONS');
  await t.test('expired private output leaves an immutable tombstone instead of reopening paid work',async()=>{
    const stub=ns.get(ns.idFromName(compacted.id));const expired=await stub.fetch('https://model-operation/testing',{method:'POST',body:JSON.stringify({action:'expire'})});assert.equal((await expired.json()).receipt.phase,'expired');const before=calls.length;await request('compact',compact,'same-key',410);assert.equal(calls.length,before);
  });
  async function seedLegacy(key,phase,known){
    const operation=operationId('owner',key),requestHash=sha(canonical(compact)),created=Date.now(),completionId=`completion_${sha(JSON.stringify(['owner',operation,'compact']))}`;
    const at=Math.floor(created/1000);
    await db.batch([
      db.prepare("INSERT INTO usage_reservations(id,account_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner',?,?,20000,'reserved',?,?)").bind(operation,`run:${operation}`,'legacy-run-identity',at,at),
      db.prepare("INSERT INTO usage_reservations(id,account_id,idempotency_key,request_hash,reserved_microusd,state,created_at,updated_at) VALUES(?,'owner',?,?,0,'reserved',?,?)").bind(completionId,`completion:${operation}:compact`,JSON.stringify({model,input_upper_bound:8192,price:null}),at,at),
    ]);
    const prepared={owner:'owner',operation,request_hash:requestHash,agent:'aux_agent',model,prefix_hash:sha(canonical(pinned)),instructions:'Legacy preserved scope.',protected:[{role:'system',content:pinned.instructions}],messages:[{role:'user',content:'Old user goal'}],native_input:[{role:'user',content:'Old user goal'}],retained:[{role:'user',content:'Old user goal'}],guidance:null,controls:{}};
    const receipt={owner:'owner',operation,request_hash:requestHash,phase,created_at_ms:created,expires_at_ms:created+86400000,admitted:true};
    const stub=ns.get(ns.idFromName(operation));await stub.fetch('https://model-operation/testing',{method:'POST',body:JSON.stringify({action:'seed',receipt,prepared,known})});return operation;
  }
  await t.test('known Rust compaction receipt migrates without a provider call and settles its original reservations',async()=>{
    const known={duration_ms:7,completion:{id:'legacy-upstream',model:model.model,message:{role:'assistant',content:'Legacy known summary'},finish_reason:'stop',usage:{reported:true,prompt_tokens:12,completion_tokens:3,total_tokens:15,cached_tokens:2,reasoning_tokens:1,cache_write_tokens:0,provider_request_id:'legacy-upstream'}}};
    const operation=await seedLegacy('legacy-known','known',known),before=calls.length;const result=await request('compact',compact,'legacy-known');assert.equal(result.id,operation);assert.equal(calls.length,before);assert.equal(await db.prepare('SELECT state FROM usage_reservations WHERE id=?').bind(operation).first('state'),'settled');
  });
  await t.test('unknown legacy in-flight dispatch is fenced, never resubmitted, and frees local execution while retaining funds',async()=>{
    const operation=await seedLegacy('legacy-unknown','in_flight'),before=calls.length;const rejected=await request('compact',compact,'legacy-unknown',503);assert.equal(rejected.error.code,'compaction_outcome_unknown');await request('compact',compact,'legacy-unknown',503);assert.equal(calls.length,before);const row=await db.prepare('SELECT state,execution_finished_at FROM usage_reservations WHERE id=?').bind(operation).first();assert.equal(row.state,'reserved');assert.ok(row.execution_finished_at>0);
  });
  await t.test('existing SDK auxiliary journey shares resolved inputs and restores protected opaque context',async()=>{
    const publicRequest=async(method,endpoint,body,expected=200,bearer=apiKey)=>{
      const response=await mf.dispatchFetch(`https://agents.test${endpoint}`,{method,headers:{Authorization:`Bearer ${bearer}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
      const result=await response.json();assert.equal(response.status,expected,`${method} ${endpoint}: ${JSON.stringify(result)}`);return result;
    };
    await runAuxiliaryJourney({mf,db,encryptionKey,request:publicRequest,provider:broadProvider});
  });

  await t.test('DeepSeek compact selects nonthinking Anthropic transport, reserves rendered input and replays without paid redispatch',async()=>{
    const input={model:'deepseek_agent',input:'Preserve this exact user goal 雪.',instructions:'Use concise bullets.'};
    const output=await request('compact',input,'deepseek-purpose-transport');assert.equal(output.usage.output_tokens_details.reasoning_tokens,0);assert.equal(output.usage.input_tokens_details.cache_write_tokens,0);assert.equal(deepseekCompactions.length,1);assert.ok(JSON.stringify(deepseekCompactions[0].messages).includes('Source context (JSON data)'));assert.ok(JSON.stringify(deepseekCompactions[0].messages).includes('Preserve this exact user goal 雪.'));
    assert.deepEqual(await request('compact',input,'deepseek-purpose-transport'),output);assert.equal(deepseekCompactions.length,1);
    const receipt=await db.prepare('SELECT request_hash FROM usage_reservations WHERE idempotency_key=?').bind(`completion:${output.id}:compact`).first();assert.ok(JSON.parse(receipt.request_hash).input_upper_bound<10000,'Funding follows actual rendered summary source, not the million-token model context limit');
  });

  await t.test('low-detail compaction delivers normalized PNG pixels rather than base64 text for each accepted format',async()=>{
    for(const [filename,mime] of [['rgb.png','image/png'],['orientation-6.jpg','image/jpeg'],['palette.gif','image/gif'],['alpha-lossless.webp','image/webp'],['animated-lossy.webp','image/webp']]){
      const source=await readFile(path.join(root,'tests/fixtures/media',filename));
      const input={model:'deepseek_agent',input:[{role:'user',content:[{type:'input_text',text:'Preserve visual evidence.'},{type:'input_image',detail:'low',image_url:`data:${mime};base64,${source.toString('base64')}`}]}]};
      const output=await request('compact',input,`media-${filename}`);assert.equal(output.object,'response.compaction');
      const sourceContent=deepseekCompactions.at(-1).messages[0].content;
      const image=sourceContent.find(part=>part.type==='image');assert.equal(image.source.media_type,'image/png');
      const normalized=Buffer.from(image.source.data,'base64');assert.equal(normalized.readUInt32BE(16),filename.endsWith('.jpg')?257:512);assert.equal(normalized.readUInt32BE(20),filename.endsWith('.jpg')?512:257);
      assert.ok(!sourceContent[0].text.includes('data:image/'),'JSON data carries a reference, not image base64 tokens');
    }
  });

  await t.test('hosted count uses the exact generation MCP/search/code/image/file-search aliases without runtime allocation',async()=>{
    const row=await db.prepare("SELECT config_json FROM agents WHERE id='aux_agent'").first();const agent=JSON.parse(row.config_json);
    agent.tool_services={image_generation:{provider:'openai_images',credential_id:'cred_auxiliary',model:'image-fixture',capabilities:{output_formats:['png'],max_references:4}}};
    await db.prepare("UPDATE agents SET config_json=? WHERE id='aux_agent'").bind(JSON.stringify(agent)).run();
    await db.prepare("INSERT INTO vector_stores(id,account_id,name,service_profile_json,created_at,last_active_at,status) VALUES('vs_auxiliary','owner','Fixture',?,?,?,'completed')").bind(deployment.env.staging.vars.FILE_SEARCH_PROFILE_JSON,Date.now(),Date.now()).run();
    const tools=[{type:'mcp',server_label:'evidence',server_url:'https://mcp.example.com/mcp',authorization:'synthetic-mcp-readonly',require_approval:'never'},{type:'web_search'},{type:'code_interpreter',container:{type:'auto',memory_limit:'1g'}},{type:'image_generation'},{type:'file_search',vector_store_ids:['vs_auxiliary']}];
    const input={model:'aux_agent',input:'Read the declared tool catalog, then answer without invoking tools.',tools};
    const sessionsBefore=await db.prepare("SELECT count(*) n FROM sessions WHERE account_id='owner'").first('n'),filesBefore=await db.prepare("SELECT count(*) n FROM space_files WHERE account_id='owner'").first('n'),contextsBefore=await db.prepare("SELECT count(*) n FROM code_contexts WHERE account_id='owner'").first('n'),callsBefore=calls.length;
    await request('input_tokens',input);
    const counted=counts.at(-1);for(const name of ['__agents_call_tool','__agents_web_search','__agents_code_interpreter','__agents_image_generation','__agents_file_search'])assert.ok(counted.tools.some(tool=>tool.name===name),name);
    assert.ok(counted.tools.some(tool=>tool.name.startsWith('__agents_mcp_')));assert.ok(!JSON.stringify(counted).includes('synthetic-mcp-readonly'));
    assert.equal(calls.length,callsBefore);assert.equal(mcp.discover,1);assert.equal(mcp.list,1);assert.equal(mcp.calls,0);
    assert.equal(await db.prepare("SELECT COUNT(*) n FROM resource_observations o JOIN usage_reservations r ON r.id=o.run_id WHERE o.account_id='owner' AND o.event_key='discovery' AND o.status='observed' AND r.session_id IS NULL AND r.state='settled'").first('n'),1,'Read-only MCP discovery has settled account-level funding');
    assert.equal(await db.prepare("SELECT count(*) n FROM sessions WHERE account_id='owner'").first('n'),sessionsBefore);assert.equal(await db.prepare("SELECT count(*) n FROM space_files WHERE account_id='owner'").first('n'),filesBefore);assert.equal(await db.prepare("SELECT count(*) n FROM code_contexts WHERE account_id='owner'").first('n'),contextsBefore);
    const response=await mf.dispatchFetch('https://agents.test/v1/responses',{method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},body:JSON.stringify(input)});const generated=await response.json();assert.equal(response.status,200,JSON.stringify(generated));assert.equal(generated.status,'completed',JSON.stringify(generated));
    assert.deepEqual(counted.tools,calls.at(-1).tools,'Count and generation share the complete lowered hosted tool catalog');assert.deepEqual(counted.input,calls.at(-1).input,'Count and generation share the exact dynamic context and native input');assert.equal(mcp.calls,0);
    const retained=generated.output.find(item=>item.type==='message');assert.ok(retained?.id);
    await request('input_tokens',{model:'aux_agent',input:[{type:'item_reference',id:retained.id}]});
    assert.ok(JSON.stringify(counts.at(-1).input).includes('Preserved goal and evidence 雪.'));assert.ok(!JSON.stringify(counts.at(-1).input).includes('item_reference'));
    const invalid=await request('input_tokens',{model:'aux_agent',input:[{type:'item_reference',id:'invalid-source'}]},undefined,400);assert.equal(invalid.error.code,'unresolved_native_item');
  });

});
