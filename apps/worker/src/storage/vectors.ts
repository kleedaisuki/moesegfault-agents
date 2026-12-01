import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import { HttpError } from '../util.js';
import { requirePaidVectorStore } from './vector-clock.js';
import type { Env } from '../types.js';
import { json, fail, uid, hash, list, limit, body, type Json } from './common.js';
import { profile, enqueue, ingest, search, type IngestKey } from './ingest.js';
const select = "SELECT vs.*,COALESCE(SUM(vf.usage_bytes),0) usage_bytes,COALESCE(SUM(vf.public_status='in_progress'),0) in_progress,COALESCE(SUM(vf.public_status='completed'),0) completed,COALESCE(SUM(vf.public_status='failed'),0) failed,COALESCE(SUM(vf.public_status='cancelled'),0) cancelled FROM vector_stores vs LEFT JOIN vector_store_public_files vf ON vf.vector_store_id=vs.id AND vf.account_id=vs.account_id AND vf.removed_at IS NULL";
function publicStore(row: Json): Json {
  const counts = { in_progress: Number(row.in_progress), completed: Number(row.completed), failed: Number(row.failed), cancelled: Number(row.cancelled), total: Number(row.in_progress) + Number(row.completed) + Number(row.failed) + Number(row.cancelled) };
  return { id: row.id, object: 'vector_store', name: row.name ?? 'Untitled vector store', metadata: parseJson(row.metadata_json), created_at: Math.floor(row.created_at / 1000), last_active_at: Math.floor(row.last_active_at / 1000), expires_after: row.expires_after_days === null ? null : { anchor: 'last_active_at', days: row.expires_after_days }, expires_at: row.expires_after_days === null ? null : Math.floor(row.last_active_at / 1000) + row.expires_after_days * 86400, status: row.status === 'completed' && counts.in_progress > 0 ? 'in_progress' : row.status, usage_bytes: row.usage_bytes, file_counts: counts };
}
function publicFile(row: Json): Json {
  return { id: row.file_id, object: 'vector_store.file', vector_store_id: row.vector_store_id, created_at: Math.floor(row.created_at / 1000), usage_bytes: row.usage_bytes, status: row.public_status ?? row.status, last_error: row.last_error_json ? parseJson(row.last_error_json) : null, attributes: parseJson(row.attributes_json), chunking_strategy: parseJson(row.chunking_json) };
}
function validAttributes(value:unknown):value is Json{
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length<=16&&Object.entries(value).every(([key,item])=>!!key&&[...key].length<=64&&!/\p{Cc}/u.test(key)&&(typeof item==='boolean'||typeof item==='number'&&Number.isFinite(item)||typeof item==='string'&&[...item].length<=512));
}
function validInput(input: Json): boolean {
  if (Object.keys(input).some(k => !['name', 'metadata', 'expires_after', 'file_ids', 'chunking_strategy'].includes(k))) return false;
  if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || [...input.name].length > 256 || input.name.includes('\0'))) return false;
  const metadata = input.metadata === undefined ? {} : input.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || Object.keys(metadata).length > 16 || Object.entries(metadata).some(([k, v]) => !k || [...k].length > 64 || typeof v !== 'string' || [...v].length > 512 || /\p{Cc}/u.test(k))) return false;
  return !input.expires_after || (input.expires_after.anchor === 'last_active_at' && Number.isInteger(input.expires_after.days) && input.expires_after.days >= 1 && input.expires_after.days <= 365);
}
export async function vectors(req: Request, env: Env, owner: string, _ctx: ExecutionContext): Promise<Response | undefined> {
  const url = new URL(req.url), path = url.pathname;
  if (path !== '/v1/vector_stores' && !path.startsWith('/v1/vector_stores/')) return undefined;
  const parts = path.split('/').filter(Boolean).slice(2), id = parts[0], method = req.method;
  if (!id) {
    if (method === 'GET') {
      const n = limit(url), order = url.searchParams.get('order') ?? 'desc';
      if (!n || !validPage(url) || !['asc', 'desc'].includes(order)) return fail(400, 'invalid_vector_store_request', 'Invalid Vector Store request');
      const after = url.searchParams.get('after'), before = url.searchParams.get('before'), cursorId = after ?? before;
      const cursor = cursorId ? await env.DB.prepare("SELECT created_at,id FROM vector_stores WHERE account_id=? AND id=? AND status NOT IN ('deleted','deleting')").bind(owner, cursorId).first<Json>() : undefined;
      if (cursorId && !cursor) return list([]);
      const cmp = (order === 'asc') !== !!before ? '>' : '<';
      const rows = await env.DB.prepare(`${select} WHERE vs.account_id=? AND vs.status NOT IN ('deleted','deleting') ${cursor ? `AND (vs.created_at,vs.id) ${cmp} (?,?)` : ''} GROUP BY vs.id ORDER BY vs.created_at ${order},vs.id ${order} LIMIT ?`).bind(owner, ...(cursor ? [cursor.created_at, cursor.id] : []), n + 1).all<Json>();
      return list(rows.results.slice(0, n).map(publicStore), rows.results.length > n);
    }
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Method not allowed');
    const input = await body(req);
    if (!input || !validInput(input)) return fail(400, 'invalid_vector_store_request', 'Invalid Vector Store request');
    if (input.file_ids?.length) { try { profile(env); } catch { return fail(503,'file_search_service_not_configured','File search service is not configured'); } }
    const id = uid('vs'), now = Date.now();
    const inserted = await env.DB.prepare("INSERT INTO vector_stores(id,account_id,name,metadata_json,created_at,last_active_at,expires_after_days) SELECT ?1,?2,?3,?4,?5,?5,?6 WHERE (SELECT COUNT(*) FROM vector_stores WHERE account_id=?2 AND status IN ('in_progress','completed'))<100 RETURNING id").bind(id, owner, input.name ?? null, stringifyJson(input.metadata ?? {}), now, input.expires_after?.days ?? null).first();
    if (!inserted) return fail(429, 'vector_store_limit_reached', 'Vector Store limit reached');
    if (input.file_ids?.length) { const error=await attachMany(env,owner,id,input.file_ids,input.chunking_strategy); if(error)return error; }
    return json(publicStore((await env.DB.prepare(`${select} WHERE vs.account_id=? AND vs.id=? GROUP BY vs.id`).bind(owner, id).first<Json>())!));
  }
  const store = await env.DB.prepare(`${select} WHERE vs.account_id=? AND vs.id=? AND vs.status NOT IN ('deleted','deleting') GROUP BY vs.id`).bind(owner, id).first<Json>();
  if (!store) return fail(404, 'vector_store_not_found', 'Vector Store or file not found');
  if (parts.length === 1) {
    if (method === 'GET') return json(publicStore(store));
    if (method === 'POST') {
      const input = await body(req);
      if (!input || !validInput(input) || input.file_ids || input.chunking_strategy) return fail(400, 'invalid_vector_store_request', 'Invalid Vector Store request');
      await env.DB.prepare('UPDATE vector_stores SET name=?,metadata_json=?,expires_after_days=? WHERE id=? AND account_id=? AND status=\'completed\'').bind(input.name === undefined ? store.name : input.name, stringifyJson(input.metadata ?? parseJson(store.metadata_json)), input.expires_after === undefined ? store.expires_after_days : input.expires_after?.days ?? null, id, owner).run();
      return json(publicStore((await env.DB.prepare(`${select} WHERE vs.account_id=? AND vs.id=? GROUP BY vs.id`).bind(owner, id).first<Json>())!));
    }
    if (method === 'DELETE') { await env.DB.prepare("UPDATE vector_stores SET status='deleting' WHERE id=? AND account_id=?").bind(id, owner).run(); return json({ id, object: 'vector_store.deleted', deleted: true }); }
    return fail(405, 'method_not_allowed', 'Method not allowed');
  }
  if (parts[1] === 'files') return member(req, env, owner, id, parts.slice(2));
  if (parts[1] === 'search' && method === 'POST')return searchRoute(req,env,owner,store);
  if (parts[1] === 'file_batches') return batches(req,env,owner,id,parts.slice(2));
  return fail(404, 'vector_store_not_found', 'Vector Store or file not found');
}
async function member(req: Request, env: Env, owner: string, store: string, tail: string[]): Promise<Response> {
  const url = new URL(req.url), id = tail[0], method = req.method;
  if (!id) {
    if (method === 'POST') { const input=await body(req); if(!input||typeof input.file_id!=='string')return fail(400,'invalid_vector_store_request','Invalid file attach request'); const error=await attachMany(env,owner,store,[input.file_id],input.chunking_strategy,input.attributes); if(error)return error; return json(publicFile((await env.DB.prepare('SELECT * FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND file_id=?').bind(owner,store,input.file_id).first<Json>())!)); }
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Method not allowed');
    return listMembers(req,env,owner,store);
  }
  const row = await env.DB.prepare('SELECT * FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND file_id=? AND removed_at IS NULL').bind(owner, store, id).first<Json>();
  if (!row) return fail(404, 'vector_store_not_found', 'Vector Store or file not found');
  if(tail[1]==='retry'&&tail.length===2&&method==='POST'){
    const input=await body(req);if(!input||Object.keys(input).length)return fail(400,'invalid_vector_store_request','Provide an empty retry request');
    const admitted=await env.DB.prepare("UPDATE vector_store_files SET funding_blocked=0,funding_required_microusd=0,last_error_json=NULL,retry_at=0 WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND status='in_progress' AND funding_blocked=1 AND removed_at IS NULL AND EXISTS(SELECT 1 FROM usage_accounts ua WHERE ua.account_id=?1 AND ua.budget_microusd-ua.spent_microusd-ua.reserved_microusd>=funding_required_microusd) AND NOT EXISTS(SELECT 1 FROM file_search_chunks c WHERE c.account_id=?1 AND c.vector_store_id=?2 AND c.file_id=?3 AND c.generation=vector_store_files.generation AND c.vector_status='embedding') AND NOT EXISTS(SELECT 1 FROM file_search_funding f JOIN resource_observations o ON o.run_id=f.id AND o.account_id=f.account_id WHERE f.account_id=?1 AND f.vector_store_id=?2 AND f.file_id=?3 AND f.generation=vector_store_files.generation AND f.operation='convert' AND o.status='pending') RETURNING generation").bind(owner,store,id).first<Json>();
    if(!admitted)return fail(409,'file_search_retry_not_admitted','Retry requires sufficient resource credit and no unknown submitted conversion or embedding');
    await enqueue(env,{owner,store,file:id,generation:admitted.generation});return json(publicFile((await env.DB.prepare('SELECT * FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND file_id=?').bind(owner,store,id).first<Json>())!));
  }
  if(tail.length===1&&method==='GET'){if(row.status==='in_progress'&&!row.funding_blocked&&row.retry_at<=Date.now()&&row.lease_until<=Date.now())await enqueue(env,{owner,store,file:id,generation:row.generation});return json(publicFile(row));}
  if (tail.length === 1 && method === 'DELETE') {
    await env.DB.prepare("UPDATE vector_store_files SET status='cancelled',removed_at=?,lease_id=NULL,lease_until=0 WHERE account_id=? AND vector_store_id=? AND file_id=?").bind(Date.now(), owner, store, id).run();
    return json({ id, object: 'vector_store.file.deleted', deleted: true });
  }
  if (tail.length === 1 && method === 'POST') {
    const input = await body(req);
    if (!input || Object.keys(input).length !== 1 || !validAttributes(input.attributes)) return fail(400, 'invalid_vector_store_request', 'Invalid Vector Store file attributes');
    await env.DB.prepare('UPDATE vector_store_files SET attributes_json=?,updated_at=? WHERE account_id=? AND vector_store_id=? AND file_id=?').bind(stringifyJson(input.attributes), Date.now(), owner, store, id).run();
    row.attributes_json = stringifyJson(input.attributes); return json(publicFile(row));
  }
  if (tail[1] === 'content' && method === 'GET') {
    const chunks = await env.DB.prepare("SELECT c.text FROM file_search_chunks c JOIN vector_store_files vf ON vf.vector_store_id=c.vector_store_id AND vf.file_id=c.file_id JOIN space_files sf ON sf.id=c.file_id WHERE c.account_id=?1 AND c.vector_store_id=?2 AND c.file_id=?3 AND vf.account_id=?1 AND vf.status='completed' AND vf.generation=c.generation AND sf.account_id=?1 AND sf.status='processed' AND sf.sha256=c.file_sha256 ORDER BY c.ordinal LIMIT 100").bind(owner,store,id).all<Json>();
    return json({ object: 'vector_store.file_content.page', data: chunks.results.map(c => ({ type: 'text', text: c.text })), has_more: false, next_page: null });
  }
  return fail(405, 'method_not_allowed', 'Method not allowed');
}
async function attachMany(env:Env,owner:string,store:string,ids:unknown,chunking:Json={type:'auto'},attributes:Json={},batchId:string|null=null):Promise<Response|undefined>{
  if(!Array.isArray(ids)||ids.length<1||ids.length>500||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length)return fail(400,'invalid_vector_store_request','Provide unique file IDs');
  if(!chunking||!['auto','static'].includes(chunking.type)||(chunking.type==='static'&&(!Number.isInteger(chunking.static?.max_chunk_size_tokens)||chunking.static.max_chunk_size_tokens<100||chunking.static.max_chunk_size_tokens>4096||!Number.isInteger(chunking.static?.chunk_overlap_tokens)||chunking.static.chunk_overlap_tokens<0||chunking.static.chunk_overlap_tokens>chunking.static.max_chunk_size_tokens/2)))return fail(400,'invalid_vector_store_request','Invalid chunking strategy');
  if(!validAttributes(attributes))return fail(400,'invalid_vector_store_request','Invalid file attributes');
  await requirePaidVectorStore(env,owner,store);
  const storeRow=await env.DB.prepare("SELECT service_profile_json FROM vector_stores WHERE id=? AND account_id=? AND status='completed' AND (expires_after_days IS NULL OR last_active_at+expires_after_days*86400000>?)").bind(store,owner,Date.now()).first<Json>();
  if(!storeRow)return fail(404,'vector_store_not_found','Vector Store not found');
  let p;try{p=profile(env,storeRow.service_profile_json);}catch{return fail(503,'file_search_service_not_configured','File search service is not configured');}
  const now=Date.now();
  const inserted=await env.DB.prepare("INSERT INTO vector_store_files(vector_store_id,file_id,account_id,file_sha256,attributes_json,chunking_json,service_profile_json,status,created_at,updated_at,generation,batch_id) SELECT ?1,sf.id,?2,sf.sha256,?4,?5,?6,'in_progress',?7,?7,lower(hex(randomblob(16))),?8 FROM space_files sf JOIN json_each(?3) f ON f.value=sf.id WHERE sf.account_id=?2 AND sf.status='processed' AND EXISTS(SELECT 1 FROM vector_stores WHERE id=?1 AND account_id=?2 AND status='completed') AND (SELECT COUNT(*) FROM space_files source WHERE source.account_id=?2 AND source.status='processed' AND source.id IN (SELECT value FROM json_each(?3)))=json_array_length(?3) AND NOT EXISTS(SELECT 1 FROM vector_store_files existing WHERE existing.account_id=?2 AND existing.vector_store_id=?1 AND existing.removed_at IS NULL AND existing.file_id IN (SELECT value FROM json_each(?3))) AND (SELECT COUNT(*) FROM vector_store_files WHERE vector_store_id=?1 AND removed_at IS NULL)+json_array_length(?3)<=10000 ON CONFLICT(vector_store_id,file_id) DO UPDATE SET generation=excluded.generation,attributes_json=excluded.attributes_json,chunking_json=excluded.chunking_json,service_profile_json=excluded.service_profile_json,status='in_progress',created_at=excluded.created_at,updated_at=excluded.updated_at,removed_at=NULL,source_staged=0,staged_chunks=0,chunk_count=0,usage_bytes=0,last_error_json=NULL,lease_id=NULL,lease_until=0,retry_at=0,embedding_model=NULL,embedding_dimensions=NULL,embedding_revision=NULL,vector_mutation_id=NULL,batch_id=excluded.batch_id WHERE vector_store_files.removed_at IS NOT NULL RETURNING file_id,generation").bind(store,owner,stringifyJson(ids),stringifyJson(attributes),stringifyJson(chunking),stringifyJson(p),now,batchId).all<{file_id:string;generation:string}>();
  if(inserted.results.length!==ids.length)return fail(400,'vector_store_source_unavailable_or_limit','A file is unavailable, already attached, or the store file limit has been reached');
  const rows=inserted.results.map(row=>({owner,store,file:row.file_id,generation:row.generation}));
  await env.DB.prepare('UPDATE vector_stores SET service_profile_json=COALESCE(service_profile_json,?),last_active_at=? WHERE id=? AND account_id=?').bind(stringifyJson(p),Date.now(),store,owner).run();
  await Promise.all(rows.map(key=>enqueue(env,key)));
  return undefined;
}
async function batchPublic(env:Env,owner:string,store:string,id:string):Promise<Json|undefined>{
  const row=await env.DB.prepare('SELECT * FROM vector_store_file_batches WHERE account_id=? AND vector_store_id=? AND id=?').bind(owner,store,id).first<Json>();
  if(!row)return undefined;
  const counts=await env.DB.prepare("SELECT COALESCE(SUM(public_status='in_progress'),0) in_progress,COALESCE(SUM(public_status='completed'),0) completed,COALESCE(SUM(public_status='failed'),0) failed,COALESCE(SUM(public_status='cancelled'),0) cancelled,COUNT(*) total FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND batch_id=?").bind(owner,store,id).first<Json>();
  const status=row.status==='in_progress'&&counts?.in_progress===0?'completed':row.status;
  return {id,object:'vector_store.files_batch',created_at:Math.floor(row.created_at/1000),vector_store_id:store,status,file_counts:counts};
}
async function batches(req:Request,env:Env,owner:string,store:string,tail:string[]):Promise<Response>{
  const id=tail[0];
  if(!id&&req.method==='POST'){
    const input=await body(req);if(!input||!Array.isArray(input.file_ids)||!input.file_ids.length)return fail(400,'invalid_vector_store_request','Provide file IDs');
    const id=uid('vsfb');await env.DB.prepare("INSERT INTO vector_store_file_batches(id,account_id,vector_store_id,created_at,status) VALUES(?,?,?,?,'in_progress')").bind(id,owner,store,Date.now()).run();
    const error=await attachMany(env,owner,store,input.file_ids,input.chunking_strategy,input.attributes,id);if(error){await env.DB.prepare("UPDATE vector_store_file_batches SET status='failed' WHERE id=? AND account_id=?").bind(id,owner).run();return error;}
    return json(await batchPublic(env,owner,store,id));
  }
  if(!id)return fail(405,'method_not_allowed','Method not allowed');
  const batch=await batchPublic(env,owner,store,id);if(!batch)return fail(404,'vector_store_not_found','Vector Store batch not found');
  if(tail.length===1&&req.method==='GET')return json(batch);
  if(tail[1]==='cancel'&&req.method==='POST'){
    await env.DB.batch([env.DB.prepare("UPDATE vector_store_file_batches SET status='cancelled' WHERE id=? AND account_id=?").bind(id,owner),env.DB.prepare("UPDATE vector_store_files SET status='cancelled',lease_id=NULL,lease_until=0 WHERE account_id=? AND vector_store_id=? AND batch_id=? AND status='in_progress'").bind(owner,store,id)]);
    return json(await batchPublic(env,owner,store,id));
  }
  if(tail[1]==='files'&&req.method==='GET'){
    return listMembers(req,env,owner,store,id);
  }
  return fail(405,'method_not_allowed','Method not allowed');
}
export class FileIngest {
  private serial:Promise<unknown>=Promise.resolve();
  constructor(private state:DurableObjectState,private env:Env){}
  async fetch(req:Request):Promise<Response>{
    if(req.method!=='POST'||new URL(req.url).pathname!=='/enqueue')return fail(404,'not_found','Not found');
    const key=await body(req) as IngestKey|undefined;
    if(!key||[key.owner,key.store,key.file,key.generation].some(v=>typeof v!=='string'||!v||v.length>1024||v.includes('\0')))return fail(400,'invalid_file_ingest_identity','Invalid ingestion identity');
    const old=await this.state.storage.get<IngestKey>('file-ingest.key.v1');
    if(old&&stringifyJson(old)!==stringifyJson(key))return fail(409,'file_ingest_identity_conflict','Ingestion identity conflict');
    await this.state.storage.put('file-ingest.key.v1',key);
    if(await this.state.storage.getAlarm()===null)await this.state.storage.setAlarm(Date.now()+1);
    return new Response(null,{status:202});
  }
  alarm():Promise<void>{
    const next=this.serial.then(()=>this.run());this.serial=next.catch(()=>undefined);return next;
  }
  private async run():Promise<void>{
    const key=await this.state.storage.get<IngestKey>('file-ingest.key.v1');if(!key)return;
    await this.state.storage.setAlarm(Date.now()+600000);
    if(await ingest(this.env,key,this.state.storage)){await this.state.storage.setAlarm(Date.now()+2000);return;}
    const pending=await this.env.DB.prepare("SELECT status,lease_until,retry_at,funding_blocked FROM vector_store_files WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND removed_at IS NULL").bind(key.owner,key.store,key.file,key.generation).first<Json>();
    if(pending?.status==='in_progress'&&!pending.funding_blocked){await this.state.storage.setAlarm(Math.max(Date.now()+2000,pending.lease_until,pending.retry_at));return;}
    await this.state.storage.delete('file-ingest.key.v1');await this.state.storage.deleteAlarm();
  }
}

async function searchRoute(req:Request,env:Env,owner:string,store:Json):Promise<Response>{
  if(store.status!=='completed'||store.expires_after_days!==null&&store.last_active_at+store.expires_after_days*86400000<=Date.now())return fail(404,'vector_store_not_found','Vector Store not found');
  const input=await body(req);if(!input||Object.keys(input).some(k=>!['query','max_num_results','filters','ranking_options','rewrite_query'].includes(k)))return fail(400,'invalid_vector_store_request','Invalid Vector Store search request');
  if(input.rewrite_query)return fail(400,'query_rewriting_unavailable','Query rewriting requires an explicitly configured inference service');
  const queries=typeof input.query==='string'?[input.query]:input.query;
  if(!Array.isArray(queries)||!queries.length||queries.length>3||queries.some(q=>typeof q!=='string'))return fail(400,'invalid_file_search_queries','Invalid file search queries');
  try{
    const pages=[];for(const [ordinal,query] of queries.entries())pages.push(await search(env,owner,store,{...input,query,_resource_event:`query:q${ordinal}`}));
    const rows=new Map<string,Json>();for(const page of pages)for(const row of page.data){const key=`${row.file_id}:${row.content[0]?.text}`;if(!rows.has(key)||(rows.get(key)!.score<row.score))rows.set(key,row);}
    const data=[...rows.values()].sort((a,b)=>b.score-a.score).slice(0,input.max_num_results??20);return json({object:'vector_store.search_results.page',search_query:queries,data,has_more:false,next_page:null});
  }catch(error){const detail=error instanceof Error?error.message:String(error),code=error instanceof HttpError?error.code:/\bbudget_exceeded\b/.test(detail)?'insufficient_credits':/^[a-z0-9_]+$/.test(detail)?detail:'internal_error',status=error instanceof HttpError?error.status:code==='insufficient_credits'?402:/not_configured|binding_missing|method_missing/.test(code)?503:/^invalid_|^requested_/.test(code)?400:500;console.error('file_search.query_failed',{owner,store:store.id,error_code:code,error:detail});return fail(status,code,'File search request failed');}
}

export async function pausedVectorControl(req:Request,env:Env,owner:string):Promise<Response|undefined>{
  const match=/^\/v1\/vector_stores\/([^/]+)\/files\/([^/]+)$/.exec(new URL(req.url).pathname);if(!match||!['GET','DELETE'].includes(req.method))return undefined;
  const row=await env.DB.prepare("SELECT * FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND file_id=? AND funding_blocked=1 AND status='in_progress' AND removed_at IS NULL").bind(owner,match[1]!,match[2]!).first<Json>();if(!row)return undefined;
  if(req.method==='GET')return json(publicFile(row));
  await env.DB.prepare("UPDATE vector_store_files SET status='cancelled',removed_at=?,lease_id=NULL,lease_until=0 WHERE account_id=? AND vector_store_id=? AND file_id=? AND funding_blocked=1 AND status='in_progress'").bind(Date.now(),owner,match[1]!,match[2]!).run();return json({id:match[2],object:'vector_store.file.deleted',deleted:true});
}

function validPage(url:URL):boolean{
  const seen=new Set<string>();
  for(const [key,value] of url.searchParams){if(seen.has(key))return false;seen.add(key);if(['limit','filter'].includes(key))continue;if(key==='order'&&['asc','desc'].includes(value))continue;if(['after','before'].includes(key)&&value.length>0&&value.length<=100)continue;return false;}
  return !(seen.has('after')&&seen.has('before'));
}
async function listMembers(req:Request,env:Env,owner:string,store:string,batch?:string):Promise<Response>{
  const url=new URL(req.url),n=limit(url),order=url.searchParams.get('order')??'desc',filter=url.searchParams.get('filter');
  if(!n||!validPage(url)||(filter&&!['in_progress','completed','failed','cancelled'].includes(filter)))return fail(400,'invalid_vector_store_pagination','Invalid Vector Store file pagination');
  const after=url.searchParams.get('after'),before=url.searchParams.get('before'),cursorId=after??before;
  const cursor=cursorId?await env.DB.prepare('SELECT created_at,file_id FROM vector_store_files WHERE account_id=? AND vector_store_id=? AND file_id=?').bind(owner,store,cursorId).first<Json>():undefined;
  if(cursorId&&!cursor)return list([]);
  const cmp=(order==='asc')!==!!before?'>':'<';
  const rows=await env.DB.prepare(`SELECT * FROM vector_store_public_files WHERE account_id=? AND vector_store_id=? AND removed_at IS NULL ${filter?'AND public_status=?':''} ${batch?'AND batch_id=?':''} ${cursor?`AND (created_at,file_id) ${cmp} (?,?)`:''} ORDER BY created_at ${order},file_id ${order} LIMIT ?`).bind(owner,store,...(filter?[filter]:[]),...(batch?[batch]:[]),...(cursor?[cursor.created_at,cursor.file_id]:[]),n+1).all<Json>();
  return list(rows.results.slice(0,n).map(publicFile),rows.results.length>n);
}
