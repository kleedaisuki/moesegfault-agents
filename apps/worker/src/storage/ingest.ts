import { parseJson,stringifyJson,cloneJson,canonicalJson,numberSource } from '../json.js';
import { compileFileFilter } from './file-filter.js';
import { HttpError } from '../util.js';
import type { Env } from '../types.js';
import { reserveAccountResources, ensureAllowance, requireResource, recordResource, finishRun, meteredDatabase, type ResourceReservation } from '../billing.js';
import { fundFileOperation,fileIOBudget,settleFileUpsert } from './file-funding.js';
import { allocateVectorClock,requirePaidVectorStore } from './vector-clock.js';
import { tokenChunkIterator,type ChunkResume,type ResumableChunk }  from '../tokenizer/chunks.js';
import { extractDocumentText } from '../attachments.js';
import { hash,floatProperty, type Json } from './common.js';
export interface Profile {
  embedding: { model: string; revision: string; dimensions: number; input_byte_limit: number };
  ai_binding: string; vector_binding: string; namespace: string;
  embedding_allocation: {resource:string;unit:string}; query_allocation: {resource:string;unit:string}; upsert_allocation: {resource:string;unit:string}; conversion_allocation?:{resource:string;unit:string};
}
export interface IngestKey { owner: string; store: string; file: string; generation: string }
export function profile(env: Env, pinned?: string | null): Profile {
  const p = parseJson(pinned ?? env.FILE_SEARCH_PROFILE_JSON ?? '{}') as Profile;
  if (!p.embedding?.model || !p.embedding.revision || !Number.isInteger(p.embedding.dimensions) || p.embedding.dimensions<1 || p.embedding.dimensions>1536 || !Number.isInteger(p.embedding.input_byte_limit) || p.embedding.input_byte_limit<4 || p.embedding.input_byte_limit>32768 || !p.namespace || p.namespace.length>64 || !env[p.ai_binding] || !env[p.vector_binding]) throw new Error('file_search_service_not_configured');
  return p;
}
interface Embeddings { data: number[][]; shape: number[] }
export async function embed(env: Env, p: Profile, texts: string[], run: ResourceReservation, event: string): Promise<number[][]> {
  if(!texts.length||texts.length>32||texts.some(text=>!text||new TextEncoder().encode(text).length>p.embedding.input_byte_limit))throw new Error('file_search_embedding_batch_limit');
  const allocation = p.embedding_allocation;
  await requireResource(env, run, event, allocation.resource, allocation.unit);
  const ai = env[p.ai_binding] as Ai;
  const result = await ai.run(p.embedding.model as Parameters<Ai['run']>[0], { text: texts, truncate_inputs: false }) as unknown as Embeddings;
  await recordResource(env, run, event, allocation.resource, allocation.unit, texts.reduce((n, t) => n + new TextEncoder().encode(t).length, 0));
  if (!Array.isArray(result.data)||result.shape?.[0]!==texts.length||result.shape?.[1]!==p.embedding.dimensions||result.data.length !== texts.length || result.data.some(v => v.length !== p.embedding.dimensions || v.some(n => !Number.isFinite(n))||v.every(n=>Math.fround(n)===0))) throw new Error('invalid_file_search_embedding_shape');
  return result.data.map(vector=>vector.map(Math.fround));
}
export async function enqueue(env: Env, key: IngestKey): Promise<void> {
  const name = `file-ingest:${await hash(stringifyJson(key))}`;
  const response = await env.FILE_INGEST.get(env.FILE_INGEST.idFromName(name)).fetch('https://file-ingest.internal/enqueue', { method: 'POST', body: stringifyJson(key) });
  if (response.status !== 202) throw new Error('file_ingest_enqueue_failed');
}
async function extraction(env:Env,key:IngestKey,row:Json,run:ResourceReservation,p:Profile,raw:Env):Promise<string>{
  if(Number(row.bytes)>16777216)throw new Error('file_extraction_byte_limit');
  const event=`source.read:${row.lease_id}`;
  await requireResource(env,run,event,'r2_operation','class_b');
  const object=await env.WORKSPACES.get(row.blob_key??row.object_key);
  await recordResource(env,run,event,'r2_operation','class_b',1);
  if(!object)throw new Error('file_search_source_unavailable');
  if(object.size>16777216)throw new Error('file_extraction_byte_limit');
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.length!==Number(row.bytes)||await hash(bytes)!==row.file_sha256)throw new Error('file_integrity_error');
  const prefix=new TextDecoder().decode(bytes.subarray(0,5)),rich=prefix==='%PDF-'||bytes[0]===80&&bytes[1]===75&&bytes[2]===3&&bytes[3]===4;
  if(!rich){
    if(String(row.content_type).startsWith('image/'))throw new Error('unsupported_or_empty_document');
    let text:string;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{throw new Error('unsupported_or_empty_document');}
    if(!text.trim()||text.includes('\0'))throw new Error('unsupported_or_empty_document');
    return text;
  }
  if(bytes.length>4194304)throw new Error('file_extraction_byte_limit');
  const prior=await env.DB.prepare('SELECT status,text,error_code FROM file_search_extractions WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND source_sha256=?').bind(key.owner,key.store,key.file,key.generation,row.file_sha256).first<Json>();
  if(prior?.status==='completed')return String(prior.text);
  if(prior)throw new Error(prior.error_code??'file_search_document_outcome_unknown');

  const allocation=p.conversion_allocation,paid=allocation?await fundFileOperation(raw,key,'convert',{...allocation,quantity:bytes.length,calls:1},row.lease_id,fileIOBudget(raw)):undefined;
  const inserted=await env.DB.prepare("INSERT INTO file_search_extractions(account_id,vector_store_id,file_id,generation,source_sha256,status,created_at_ms) SELECT ?1,?2,?3,?4,?5,'dispatched',?7 WHERE EXISTS(SELECT 1 FROM vector_store_files vf JOIN space_files sf ON sf.id=vf.file_id AND sf.account_id=vf.account_id WHERE vf.account_id=?1 AND vf.vector_store_id=?2 AND vf.file_id=?3 AND vf.generation=?4 AND vf.lease_id=?6 AND vf.status='in_progress' AND vf.lease_until>?7 AND sf.status='processed' AND sf.sha256=?5) ON CONFLICT DO NOTHING RETURNING file_id").bind(key.owner,key.store,key.file,key.generation,row.file_sha256,row.lease_id,Date.now()).first();
  if(!inserted)throw new Error('file_search_extraction_lease_lost');
  const conversion='provider';if(allocation&&paid)await requireResource(env,paid,conversion,allocation.resource,allocation.unit);
  const started=Date.now();let observed:Record<string,unknown>|undefined;
  let text:string;
  try{
    const converted=await extractDocumentText({...env,AI:env[p.ai_binding] as Ai},bytes,diagnostics=>{observed=diagnostics;});
    if(converted===null)throw new Error('unsupported_or_empty_document');
    text=converted;
    if(allocation&&paid)await recordResource(env,paid,conversion,allocation.resource,allocation.unit,bytes.length);
    if(!text.trim()||new TextEncoder().encode(text).length>1048576)throw new Error('file_search_document_text_limit');
  }catch(error){
    const code=error instanceof HttpError?error.code:error instanceof Error&&/^[a-z0-9_]+$/.test(error.message)?error.message:'file_search_document_outcome_unknown';
    const complete=observed?.body_complete===true,notDispatched=observed===undefined;
    if(allocation&&paid&&(complete||notDispatched))await recordResource(env,paid,conversion,allocation.resource,allocation.unit,notDispatched?0:bytes.length);
    const diagnostics=observed??{phase:'not_dispatched',input_bytes:bytes.length,input_sha256:row.file_sha256,elapsed_ms:Date.now()-started,error_code:code,body_complete:false};
    await env.DB.prepare("UPDATE file_search_extractions SET diagnostics_json=COALESCE(diagnostics_json,?) WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND status='dispatched'").bind(stringifyJson(diagnostics),key.owner,key.store,key.file,key.generation).run();
    if(complete||notDispatched)await env.DB.prepare("UPDATE file_search_extractions SET status='failed',error_code=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND status='dispatched'").bind(code,key.owner,key.store,key.file,key.generation).run();
    if(paid&&(complete||notDispatched))await finishRun(raw,paid);
    throw error;
  }
  const diagnostics=observed??{phase:'decoded',input_bytes:bytes.length,input_sha256:row.file_sha256,text_bytes:new TextEncoder().encode(text).length,elapsed_ms:Date.now()-started,body_complete:true};
  await env.DB.prepare("UPDATE file_search_extractions SET status='completed',text=?,diagnostics_json=COALESCE(diagnostics_json,?) WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND status='dispatched'").bind(text,stringifyJson(diagnostics),key.owner,key.store,key.file,key.generation).run();
  if(paid)await finishRun(raw,paid);
  return text;
}
async function claimEffect(env:Env,key:IngestKey,lease:string,chunks:Json[],from:string,to:string,event:string):Promise<boolean>{
  if(!chunks.length)return true;
  const ids=stringifyJson(chunks.map(c=>c.chunk_id)),now=Date.now();
  const result=await env.DB.prepare("UPDATE file_search_chunks SET vector_status=?7,vector_effect_event=?8,vector_effect_started_at=?9 WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND chunk_id IN (SELECT value FROM json_each(?6)) AND vector_status=?10 AND (SELECT COUNT(*) FROM file_search_chunks c WHERE c.account_id=?1 AND c.vector_store_id=?2 AND c.file_id=?3 AND c.generation=?4 AND c.chunk_id IN (SELECT value FROM json_each(?6)) AND c.vector_status=?10)=json_array_length(?6) AND EXISTS(SELECT 1 FROM vector_store_files vf JOIN space_files sf ON sf.id=vf.file_id AND sf.account_id=vf.account_id JOIN vector_stores vs ON vs.id=vf.vector_store_id AND vs.account_id=vf.account_id WHERE vf.account_id=?1 AND vf.vector_store_id=?2 AND vf.file_id=?3 AND vf.generation=?4 AND vf.lease_id=?5 AND vf.lease_until>?9 AND vf.status='in_progress' AND vf.removed_at IS NULL AND sf.status='processed' AND sf.sha256=vf.file_sha256 AND vs.status='completed' AND (vs.expires_after_days IS NULL OR vs.last_active_at+vs.expires_after_days*86400000>?9)) RETURNING chunk_id").bind(key.owner,key.store,key.file,key.generation,lease,ids,to,event,now,from).all<{chunk_id:string}>();
  return result.results.length===chunks.length;
}
let ingestBusy=false;
export async function ingest(env:Env,key:IngestKey,storage?:DurableObjectStorage):Promise<boolean>{
  if(ingestBusy)return true;ingestBusy=true;
  try{return await ingestTurn(env,key,storage);}finally{ingestBusy=false;}
}
interface ChunkCursor {count:number;resume?:ChunkResume}
interface ChunkIntent {owner:string;store:string;file:string;generation:string;sha256:string;before:ChunkCursor;after?:ChunkCursor}
const chunkCheckpoint='file-ingest.chunking.v1';
async function stageSource(env:Env,raw:Env,key:IngestKey,row:Json,lease:string,p:Profile,run:ResourceReservation,storage?:DurableObjectStorage):Promise<boolean>{
  if(row.source_staged){await storage?.delete(chunkCheckpoint);return true;}
  const source=await env.DB.prepare("SELECT * FROM space_files WHERE account_id=? AND id=? AND status='processed' AND sha256=?").bind(key.owner,key.file,row.file_sha256).first<Json>();
  if(!source)throw new Error('file_ingest_lease_lost');
  const text=await extraction(env,key,{...row,...source,file_sha256:row.file_sha256},run,p,raw),strategy=parseJson<Json>(row.chunking_json),committed=Number(row.staged_chunks??0),saved=await storage?.get<ChunkIntent>(chunkCheckpoint);
  let cursor:ChunkCursor={count:0};
  if(saved){
    if(saved.owner!==key.owner||saved.store!==key.store||saved.file!==key.file||saved.generation!==key.generation||saved.sha256!==row.file_sha256)throw new Error('file_search_chunk_checkpoint_invalid');
    if(saved.after?.count===committed)cursor=saved.after;else if(saved.before.count===committed)cursor=saved.before;else throw new Error('file_search_stage_cursor_invalid');
  }
  const iterator=tokenChunkIterator(text,strategy as Parameters<typeof tokenChunkIterator>[1],p.embedding.input_byte_limit,cursor.resume);
  while(cursor.count<committed){const next=await iterator.next();if(next.done)throw new Error('file_search_stage_cursor_invalid');cursor={count:cursor.count+1,resume:next.value.resume};}
  const deadline=Date.now()+20000;
  for(;;){
    if(Date.now()>=deadline)return false;
    const batch:ResumableChunk[]=[];for(let i=0;i<32;i++){const next=await iterator.next();if(next.done)break;batch.push(next.value);}
    if(!batch.length)break;
    const after:ChunkCursor={count:cursor.count+batch.length,resume:batch.at(-1)!.resume},intent:ChunkIntent={...key,sha256:row.file_sha256,before:cursor,after};
    await storage?.put(chunkCheckpoint,intent);
    const paid=await fundFileOperation(raw,key,`stage:${cursor.count}:${batch.length}`,undefined,lease,fileIOBudget(raw)),db=meteredDatabase(raw,paid,`stage.${lease}.${cursor.count}`),statements:D1PreparedStatement[]=[];
    for(let i=0;i<batch.length;i++){
      const c=batch[i]!.chunk,ordinal=cursor.count+i,id=await hash(stringifyJson([key.store,key.file,key.generation,ordinal]));
      statements.push(db.prepare(`INSERT INTO file_search_chunks(chunk_id,account_id,vector_store_id,file_id,file_sha256,generation,ordinal,text,byte_start,byte_end,embedding_model,embedding_dimensions,embedding_revision) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13 WHERE EXISTS(SELECT 1 FROM vector_store_files vf JOIN space_files sf ON sf.account_id=vf.account_id AND sf.id=vf.file_id JOIN vector_stores vs ON vs.account_id=vf.account_id AND vs.id=vf.vector_store_id WHERE vf.account_id=?2 AND vf.vector_store_id=?3 AND vf.file_id=?4 AND vf.generation=?6 AND vf.lease_id=?14 AND vf.lease_until>?15 AND vf.status='in_progress' AND vf.removed_at IS NULL AND sf.status='processed' AND sf.sha256=?5 AND vs.status='completed' AND (vs.expires_after_days IS NULL OR vs.last_active_at+vs.expires_after_days*86400000>?15)) ON CONFLICT(chunk_id) DO NOTHING`).bind(id,key.owner,key.store,key.file,row.file_sha256,key.generation,ordinal,c.text,c.byte_start,c.byte_end,p.embedding.model,p.embedding.dimensions,p.embedding.revision,lease,Date.now()));
    }
    statements.push(db.prepare("UPDATE vector_store_files SET staged_chunks=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=? AND status='in_progress'").bind(after.count,key.owner,key.store,key.file,key.generation,lease));
    await db.batch(statements);cursor=after;
    await storage?.put(chunkCheckpoint,{...intent,before:cursor,after:undefined});await finishRun(raw,paid);
  }
  await env.DB.prepare("UPDATE vector_store_files SET source_staged=1,staged_chunks=?,chunk_count=?,embedding_model=?,embedding_dimensions=?,embedding_revision=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=? AND status='in_progress'").bind(cursor.count,cursor.count,p.embedding.model,p.embedding.dimensions,p.embedding.revision,key.owner,key.store,key.file,key.generation,lease).run();
  row.chunk_count=cursor.count;row.source_staged=1;await storage?.delete(chunkCheckpoint);return true;
}
async function embedPending(env:Env,raw:Env,key:IngestKey,lease:string,p:Profile,pending:Json[]):Promise<void>{
  if(pending.some(c=>c.vector_status==='embedding')){
    const observed=await env.DB.prepare("SELECT status FROM resource_observations WHERE account_id=? AND run_id=? AND event_key='provider'").bind(key.owner,pending[0]!.vector_effect_event).first<{status:string}>();
    throw new Error(observed?.status==='observed'?'file_search_embedding_receipt_unavailable':'file_search_embedding_outcome_unknown');
  }
  const chunks=pending.filter(c=>!c.vector_json&&c.vector_status==='pending');if(!chunks.length)return;
  const a=p.embedding_allocation,quantity=chunks.reduce((n,c)=>n+new TextEncoder().encode(c.text).length,0),paid=await fundFileOperation(raw,key,`embed:${chunks[0]!.ordinal}:${chunks.length}`,{...a,quantity,calls:1},lease,fileIOBudget(raw));
  if(!await claimEffect(env,key,lease,chunks,'pending','embedding',paid.id))throw new Error('file_ingest_lease_lost');
  const vectors=await embed(env,p,chunks.map(c=>c.text),paid,'provider');
  await env.DB.batch(chunks.map((c,i)=>env.DB.prepare("UPDATE file_search_chunks SET vector_status='embedded',vector_json=?,vector_effect_event=NULL WHERE chunk_id=? AND account_id=?").bind(stringifyJson(vectors[i]),c.chunk_id,key.owner)));
  await finishRun(raw,paid);
  for(let i=0;i<chunks.length;i++){chunks[i]!.vector_json=stringifyJson(vectors[i]);chunks[i]!.vector_status='embedded';}
}
async function upsertPending(env:Env,raw:Env,key:IngestKey,lease:string,p:Profile,pending:Json[]):Promise<void>{
  const chunks=pending.filter(c=>c.vector_json&&c.vector_status==='embedded');if(!chunks.length)return;
  const a=p.upsert_allocation,quantity=chunks.length*p.embedding.dimensions,paid=await fundFileOperation(raw,key,`upsert:${chunks[0]!.ordinal}:${chunks.length}`,{...a,quantity,calls:1},lease,fileIOBudget(raw));
  if(!await claimEffect(env,key,lease,chunks,'embedded','upserting',paid.id))throw new Error('file_ingest_lease_lost');
  const ownerHash=await hash(key.owner),records=chunks.map(c=>({id:String(c.chunk_id),values:parseJson<number[]>(c.vector_json),namespace:p.namespace,metadata:{owner_hash:ownerHash,store_id:key.store,file_id:key.file,generation:key.generation,chunk_id:String(c.chunk_id),model_revision:p.embedding.revision}}));
  await requireResource(env,paid,'provider',a.resource,a.unit);
  const result=await (env[p.vector_binding] as VectorizeIndex).upsert(records) as unknown as {mutationId?:unknown};
  await recordResource(env,paid,'provider',a.resource,a.unit,quantity);
  if(typeof result.mutationId!=='string'||!result.mutationId||result.mutationId.length>256)throw new Error('invalid_file_search_vector_mutation');
  await env.DB.batch(chunks.map(c=>env.DB.prepare("UPDATE file_search_chunks SET vector_status='submitted',vector_mutation_id=? WHERE chunk_id=? AND account_id=?").bind(result.mutationId,c.chunk_id,key.owner)));
  await finishRun(raw,paid);
}
async function publishVisible(env:Env,raw:Env,key:IngestKey,lease:string,p:Profile):Promise<void>{
  const rows=await env.DB.prepare("SELECT chunk_id,ordinal,vector_json,vector_effect_event FROM file_search_chunks WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND vector_status IN ('submitted','upserting') ORDER BY ordinal LIMIT 32").bind(key.owner,key.store,key.file,key.generation).all<Json>(),chunks=rows.results;if(!chunks.length)return;
  const a=p.query_allocation,paid=await fundFileOperation(raw,key,`visibility:${chunks[0]!.ordinal}:${chunks.length}:${lease}`,{...a,quantity:p.embedding.dimensions,calls:Math.ceil(chunks.length/16)},lease,fileIOBudget(raw)),vector=env[p.vector_binding] as VectorizeIndex;
  let allVisible=true;
  for(let offset=0;offset<chunks.length;offset+=16){
    const batch=chunks.slice(offset,offset+16),event=`provider:${offset/16}`,filter={owner_hash:{$eq:await hash(key.owner)},store_id:{$eq:key.store},file_id:{$eq:key.file},chunk_id:{$in:batch.map(c=>c.chunk_id)}};
    if(new TextEncoder().encode(stringifyJson(filter)).length>2048)throw new Error('file_search_vector_filter_batch_limit');
    await requireResource(env,paid,event,a.resource,a.unit);
    const found=await vector.query(parseJson<number[]>(batch[0]!.vector_json),{namespace:p.namespace,topK:batch.length,returnValues:false,returnMetadata:'none',filter});
    await recordResource(env,paid,event,a.resource,a.unit,p.embedding.dimensions);
    const ids=new Set(found.matches.map(c=>c.id));allVisible&&=batch.every(c=>ids.has(c.chunk_id));
  }
  await finishRun(raw,paid);if(!allVisible)return;
  const effects=new Map<string,number>();for(const c of chunks){if(typeof c.vector_effect_event!=='string')throw new Error('file_search_vector_effect_missing');effects.set(c.vector_effect_event,(effects.get(c.vector_effect_event)??0)+p.embedding.dimensions);}
  for(const [effect,quantity] of effects)await settleFileUpsert(raw,key,effect,p.upsert_allocation,quantity);
  await env.DB.batch(chunks.map(c=>env.DB.prepare("UPDATE file_search_chunks SET vector_status='visible',vector_json=NULL WHERE chunk_id=? AND account_id=? AND vector_store_id=? AND file_id=? AND generation=?").bind(c.chunk_id,key.owner,key.store,key.file,key.generation)));
}
async function ingestTurn(raw:Env,key:IngestKey,storage?:DurableObjectStorage):Promise<boolean>{
  const lease=crypto.randomUUID().replaceAll('-',''),started=Date.now();let run:ResourceReservation|undefined,env=raw;
  const wall=`ingest:${lease}:durable`;
  try{
    await ensureAllowance(raw,key.owner);
    run=await fundFileOperation(raw,key,`turn:${lease}`);
    env={...raw,DB:meteredDatabase(raw,run,`ingest.${lease}`)};
    await requireResource(raw,run,wall,'durable_object','wall_ms');
    const row=await env.DB.prepare("UPDATE vector_store_files SET lease_id=?5,lease_until=?6+600000 WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND status='in_progress' AND removed_at IS NULL AND funding_blocked=0 AND lease_until<=?6 RETURNING *").bind(key.owner,key.store,key.file,key.generation,lease,started).first<Json>();
    if(!row)return false;
    if(row.chunking_revision!=='deepseek-recipe-0.2.0/plain-v1:b64f58e1ec67577c2fc4b6b93689b12da288a974e46c088bad52ae6e5defe5f8:text-splitter-0.33.1:v1')throw new Error('file_search_chunking_revision_unavailable');
    const p=profile(env,row.service_profile_json),sealed=await stageSource(env,raw,key,row,lease,p,run,storage);
    if(!sealed){await env.DB.prepare('UPDATE vector_store_files SET lease_id=NULL,lease_until=0,retry_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?').bind(Date.now()+2000,key.owner,key.store,key.file,key.generation,lease).run();return true;}
    await allocateVectorClock(env,key.owner,key.store,key.file,key.generation,Number(row.chunk_count),p.embedding.dimensions,lease);
    const pending=await env.DB.prepare("SELECT * FROM file_search_chunks WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND vector_status=(SELECT vector_status FROM file_search_chunks WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND vector_status!='visible' ORDER BY ordinal LIMIT 1) ORDER BY ordinal LIMIT 32").bind(key.owner,key.store,key.file,key.generation).all<Json>();
    await embedPending(env,raw,key,lease,p,pending.results);await upsertPending(env,raw,key,lease,p,pending.results);await publishVisible(env,raw,key,lease,p);
    const remaining=await env.DB.prepare("SELECT COUNT(*) count FROM file_search_chunks WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND vector_status!='visible'").bind(key.owner,key.store,key.file,key.generation).first<{count:number}>();
    if(!remaining?.count){await env.DB.prepare("UPDATE vector_store_files SET status='completed',updated_at=?7,lease_id=NULL,lease_until=0,usage_bytes=(SELECT COALESCE(SUM(length(CAST(text AS BLOB)))+COUNT(*)*?8*4,0) FROM file_search_chunks WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4) WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND lease_id=?5 AND lease_until>?7 AND status='in_progress' AND removed_at IS NULL AND (SELECT COUNT(*) FROM file_search_chunks WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND vector_status='visible')=?6 AND EXISTS(SELECT 1 FROM space_files WHERE account_id=?1 AND id=?3 AND status='processed' AND sha256=file_sha256)").bind(key.owner,key.store,key.file,key.generation,lease,row.chunk_count,Date.now(),p.embedding.dimensions).run();return false;}
    await env.DB.prepare('UPDATE vector_store_files SET lease_id=NULL,lease_until=0,retry_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?').bind(Date.now()+2000,key.owner,key.store,key.file,key.generation,lease).run();return true;
  }catch(error){
    const detail=error instanceof Error?error.message:String(error),code=error instanceof HttpError?error.code:/^[a-z0-9_]+$/.test(detail)?detail:'file_search_ingestion_failed',funding=/file_search_budget_required|insufficient_credits|budget_exceeded|resource_account_blocked/.test(detail),retryable=/fetch|network|timeout|temporar|service_unavailable/i.test(detail);
    console.error('file_search.ingest_failed',{...key,error_code:code,error:detail});
    await env.DB.prepare("UPDATE vector_store_files SET status=?,last_error_json=?,funding_blocked=?,funding_required_microusd=?,retry_at=?,lease_id=NULL,lease_until=0,updated_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?").bind(retryable||funding?'in_progress':'failed',stringifyJson({code,message:'File ingestion could not complete'}),funding?1:0,funding?Number(raw.RUN_RESOURCE_RESERVATION_MICROUSD??20000):0,Date.now()+30000,Date.now(),key.owner,key.store,key.file,key.generation,lease).run();return retryable;
  }finally{if(run)try{await recordResource(raw,run,wall,'durable_object','wall_ms',Date.now()-started);await finishRun(raw,run);}catch(error){console.error('file_search.settlement_deferred',{...key,operation_id:run.id,error:String(error)});}}
}
export async function search(env:Env,owner:string,store:Json,input:Json):Promise<Json>{return searchCollections(env,owner,[store],input,false,env.STORAGE_RESOURCE_RESERVATION as ResourceReservation|undefined);}
export async function searchCollections(env:Env,owner:string,stores:Json[],input:Json,includeChunkId=false,resources?:ResourceReservation):Promise<Json>{
  if(!stores.length||stores.length>32)throw new Error('invalid_file_search_options');
  const storeIds=stores.map(store=>store.id),scope=stringifyJson(storeIds);let selected:Profile|undefined,encodedProfile:string|undefined;
  for(const store of stores){await requirePaidVectorStore(env,owner,store.id);const p=profile(env,store.service_profile_json),encoded=canonicalJson(p);if(encodedProfile!==undefined&&encodedProfile!==encoded)throw new HttpError(409,'file_search_store_requires_reindex');selected=p;encodedProfile=encoded;}
  const query=input.query;
  if(typeof query!=='string'||!query.trim()||query.includes('\0')||new TextEncoder().encode(query).length>8192) throw new Error('invalid_file_search_query');
  if(input.ranking_options?.ranker&&!['none','auto'].includes(input.ranking_options.ranker))throw new Error('requested_file_search_ranker_unavailable');
  const weights=input.ranking_options?.hybrid_search??{};
  const lexicalWeight=Number(weights.text_weight??1),semanticWeight=Number(weights.embedding_weight??1);
  if(!Number.isFinite(lexicalWeight)||!Number.isFinite(semanticWeight)||lexicalWeight<0||semanticWeight<0||lexicalWeight+semanticWeight<=0||!Number.isFinite(lexicalWeight+semanticWeight))throw new Error('invalid_file_search_hybrid_weights');
  const count=Number(input.max_num_results??20),threshold=Number(input.ranking_options?.score_threshold??0);
  if(!Number.isInteger(count)||count<1||count>50||!Number.isFinite(threshold)||threshold<0||threshold>1)throw new Error('invalid_file_search_options');
  const filter=compileFileFilter(input.filters,3),eligibleRows=semanticWeight>0?(await env.DB.prepare(`SELECT vf.vector_store_id,vf.file_id,vf.embedding_model,vf.embedding_dimensions,vf.embedding_revision FROM vector_store_files vf JOIN vector_stores vs ON vs.id=vf.vector_store_id AND vs.account_id=vf.account_id JOIN space_files sf ON sf.id=vf.file_id AND sf.account_id=vf.account_id WHERE vf.account_id=?1 AND vf.vector_store_id IN (SELECT value FROM json_each(?2)) AND vf.status='completed' AND vf.removed_at IS NULL AND sf.status='processed' AND sf.sha256=vf.file_sha256 AND vs.status='completed' AND (vs.expires_after_days IS NULL OR vs.last_active_at+vs.expires_after_days*86400000>unixepoch()*1000) AND (${filter.sql}) ORDER BY vf.vector_store_id,vf.file_id LIMIT 2049`).bind(owner,scope,...filter.bindings).all<Json>()).results:[];
  if(eligibleRows.length>2048)throw new Error('file_search_eligible_file_budget_exceeded');
  if(eligibleRows.some(row=>row.embedding_model!==selected!.embedding.model||row.embedding_dimensions!==selected!.embedding.dimensions||row.embedding_revision!==selected!.embedding.revision))throw new HttpError(409,'file_search_store_requires_reindex');
  const eligible=[...new Set(eligibleRows.map(row=>row.file_id))];
  const p=selected!;
  let matches:{matches:{id:string;score:number}[]}={matches:[]},run:ResourceReservation|undefined;
  if(semanticWeight>0&&eligible.length){
    run=resources??await reserveAccountResources(env,owner,`file-search:${crypto.randomUUID()}`);
    const event=String(input._resource_event??'query');
    const vectors=await embed(env,p,[query],run,`${event}:embedding`),allocation=p.query_allocation;
    const vector=env[p.vector_binding] as VectorizeIndex,all=new Map<string,{id:string;score:number}>();
    for(const store of storeIds){const files=eligibleRows.filter(row=>row.vector_store_id===store).map(row=>row.file_id);for(let offset=0;offset<files.length;offset+=24){
      const filter={owner_hash:{$eq:await hash(owner)},store_id:{$eq:store},file_id:{$in:files.slice(offset,offset+24)}},operation=`${event}:vector:${store}:${offset}`;
      if(new TextEncoder().encode(stringifyJson(filter)).length>2048)throw new Error('file_search_vector_filter_batch_limit');
      await requireResource(env,run,operation,allocation.resource,allocation.unit);
      const response=await vector.query(vectors[0]!,{namespace:p.namespace,topK:100,returnValues:false,returnMetadata:'none',filter});
      await recordResource(env,run,operation,allocation.resource,allocation.unit,p.embedding.dimensions);
      if(response.matches.length>100||response.matches.some(hit=>hit.id.length>64||!Number.isFinite(hit.score)))throw new Error('invalid_file_search_vector_matches');
      for(const hit of response.matches)if(!all.has(hit.id)||all.get(hit.id)!.score<hit.score)all.set(hit.id,hit);
    }}
    matches={matches:[...all.values()].sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,100)};
  }
  const currentFilter=compileFileFilter(input.filters,4);
  const live=`c.account_id=?1 AND c.vector_store_id IN (SELECT value FROM json_each(?2)) AND vf.status='completed' AND vf.removed_at IS NULL AND sf.status='processed' AND c.generation=vf.generation AND c.file_sha256=sf.sha256 AND vf.file_sha256=c.file_sha256 AND c.embedding_model=vf.embedding_model AND c.embedding_dimensions=vf.embedding_dimensions AND c.embedding_revision=vf.embedding_revision AND c.vector_status='visible' AND (${currentFilter.sql})`;
  const joins='JOIN vector_store_files vf ON vf.account_id=c.account_id AND vf.vector_store_id=c.vector_store_id AND vf.file_id=c.file_id JOIN space_files sf ON sf.account_id=c.account_id AND sf.id=c.file_id';
  const lexical=query.split(/\p{White_Space}+/u).filter(Boolean).slice(0,128).map(x=>`"${x.replaceAll('"','""')}"`).join(' OR ');
  const lex=lexical&&lexicalWeight>0?(await env.DB.prepare(`SELECT c.chunk_id,c.file_id,c.text,sf.filename,vf.attributes_json FROM file_search_fts JOIN file_search_chunks c ON c.id=file_search_fts.rowid ${joins} WHERE ${live} AND file_search_fts MATCH ?3 ORDER BY bm25(file_search_fts),c.chunk_id LIMIT 100`).bind(owner,scope,lexical,...currentFilter.bindings).all<Json>()).results:[];
  const sem=matches.matches.length?(await env.DB.prepare(`SELECT c.chunk_id,c.file_id,c.text,sf.filename,vf.attributes_json FROM file_search_chunks c ${joins} WHERE ${live} AND c.chunk_id IN (SELECT value FROM json_each(?3))`).bind(owner,scope,stringifyJson(matches.matches.map(m=>m.id)),...currentFilter.bindings).all<Json>()).results:[];
  const byId=new Map<string,Json>(),scores=new Map<string,number>();
  for(let i=0;lexicalWeight>0&&i<lex.length;i++){const row=lex[i]!;byId.set(row.chunk_id,row);scores.set(row.chunk_id,(scores.get(row.chunk_id)??0)+lexicalWeight/(60+i+1));}
  const semById=new Map(sem.map(row=>[row.chunk_id,row]));
  let semanticRank=0;for(const hit of matches.matches){const row=semById.get(hit.id);if(!row||semanticWeight===0)continue;byId.set(row.chunk_id,row);scores.set(row.chunk_id,(scores.get(row.chunk_id)??0)+semanticWeight/(60+ ++semanticRank));}
  const ranked=[...byId.values()].sort((a,b)=>(scores.get(b.chunk_id)??0)-(scores.get(a.chunk_id)??0)||a.chunk_id.localeCompare(b.chunk_id));
  const data=ranked.map(row=>floatProperty({...includeChunkId?{chunk_id:row.chunk_id}:{},file_id:row.file_id,filename:row.filename,score:(scores.get(row.chunk_id)??0)/((lexicalWeight+semanticWeight)/61),attributes:parseJson(row.attributes_json),content:[{type:'text',text:row.text}]},'score')).filter(row=>row.score>=threshold).slice(0,Math.min(50,Math.max(1,count)));
  await env.DB.prepare('UPDATE vector_stores SET last_active_at=? WHERE account_id=? AND id IN (SELECT value FROM json_each(?))').bind(Date.now(),owner,scope).run();
  if(run&&!resources)await finishRun(env,run);
  return {object:'vector_store.search_results.page',search_query:query,data,has_more:false,next_page:null};
}
