import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import type { Env } from '../types.js';
import { json, fail, hash, uid, list, limit, body, stableStringify, type Json } from './common.js';
import { readChunkJson as read } from '../persistence.js';
import { reserveAccountResources,requireResource,recordResource,finishRun,meteredDatabase,type ResourceReservation } from '../billing.js';
import { HttpError } from '../util.js';
import { publish, recoverCapacity, capacityUsage, reserveEscrow, knownLease, validateLease, releaseEscrow, extendEscrow, validateCommit, rejectReservedInputs, type Lease, type Body } from './capacity.js';
interface Conversation extends Json {
  id: string; owner: string; created_at: number; metadata: Json | null; revision: number; deleted: boolean;
  items: string[]; tombstones: string[]; committed_responses: Record<string, number>; admitted_responses: string[];
  active_response_id: string | null; active_session_id: string | null; active_activated: boolean;
  pending_expires_at_ms: number | null; execution_hint: Json | null; quota_header_blocks: number;
}
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const validMeta = (meta: unknown): meta is Json|null => meta===null || (!!meta && typeof meta === 'object' && !Array.isArray(meta) && Object.entries(meta).length <= 16 && Object.entries(meta).every(([k,v])=>[...k].length<=64&&typeof v==='string'&&[...v].length<=512));
const serviceOwned=(id:string):boolean=>/^(?:hosted|discovery|mcp|mcpr|mcpl|prog|progout|pcall|presult)_[0-9a-f]{64}$/.test(id)||/^(?:fc|msg)_resp_[A-Za-z0-9_-]+_\d{1,20}$/.test(id)||/^item_resp_[A-Za-z0-9_-]+_\d{1,20}_\d{1,20}$/.test(id);
const itemTypes=new Set(['message','function_call','function_call_output','file_search_call','web_search_call','image_generation_call','computer_call','computer_call_output','tool_search_call','tool_search_output','additional_tools','configuration_update','reasoning','program','program_output','compaction','code_interpreter_call','local_shell_call','local_shell_call_output','shell_call','shell_call_output','apply_patch_call','apply_patch_call_output','mcp_list_tools','mcp_approval_request','mcp_approval_response','mcp_call','custom_tool_call','custom_tool_call_output']);
const publicConversation = (c: Conversation) => ({ id: c.id, object: 'conversation', created_at: c.created_at, metadata: c.metadata });
export async function conversations(req: Request, env: Env, owner: string): Promise<Response | undefined> {
  const url = new URL(req.url), path = url.pathname;
  if (path !== '/v1/conversations' && !path.startsWith('/v1/conversations/')) return undefined;
  let input: Json | undefined, id: string, suffix: string;
  if (path === '/v1/conversations') {
    if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Method not allowed');
    if (url.search) return fail(400, 'invalid_request', 'Conversation create does not accept query parameters');
    input = await body(req);
    if (!input || Object.keys(input).some(k => !['metadata', 'items'].includes(k))) return fail(400, 'invalid_request', 'Conversation create accepts metadata and items only');
    const key = req.headers.get('idempotency-key');
    if (key !== null && (!key || key.length > 255 || /\p{Cc}/u.test(key))) return fail(400, 'invalid_request', 'Invalid Idempotency-Key');
    id = key === null ? uid('conv') : `conv_${await hash(`${owner}\0${key}`)}`;
    const requestHash = await hash(stableStringify(input));
    await env.DB.prepare('INSERT INTO conversation_routes(id,account_id,request_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING').bind(id, owner, requestHash, Date.now()).run();
    const row = await env.DB.prepare('SELECT request_hash FROM conversation_routes WHERE id=? AND account_id=?').bind(id, owner).first<Json>();
    if (!row) return fail(404, 'not_found', 'Conversation not found');
    if (row.request_hash !== requestHash) return fail(409, 'idempotency_conflict', 'Idempotency key was used with different parameters');
    suffix = '/init'; input.id = id;
  } else {
    const match = /^\/v1\/conversations\/([^/]+)(?:\/(items)(?:\/([^/]+))?|\/(purge))?$/.exec(path);
    if (!match || !validId(match[1]) || (match[3] && !validId(match[3]))) return fail(404, 'not_found', 'Conversation not found');
    id = match[1]; suffix = match[4] ? '/purge' : match[2] ? `/items${match[3] ? `/${match[3]}` : ''}` : '/metadata';
    const allowed = suffix === '/purge' ? ['POST'] : suffix === '/metadata' ? ['GET', 'POST', 'DELETE'] : suffix === '/items' ? ['GET', 'POST'] : ['GET', 'DELETE'];
    if (!allowed.includes(req.method)) return fail(405, 'method_not_allowed', 'Method not allowed');
    if (!await env.DB.prepare('SELECT id FROM conversation_routes WHERE id=? AND account_id=?').bind(id, owner).first()) return fail(404, 'not_found', 'Conversation not found');
    if (req.method === 'POST' && suffix !== '/purge') {
      input = await body(req);
      const key = suffix === '/metadata' ? 'metadata' : 'items';
      if (!input || Object.keys(input).length !== 1 || !(key in input)) return fail(400, 'invalid_request', 'Unexpected conversation operation fields');
    }
  }
  const includeValues=new Set(['web_search_call.action.sources','code_interpreter_call.outputs','computer_call_output.output.image_url','file_search_call.results','message.input_image.image_url','message.output_text.logprobs','reasoning.encrypted_content']),seen=new Set<string>();
  for(const [key,value] of url.searchParams){if(['include','include[]'].includes(key)&&suffix.startsWith('/items')&&req.method!=='DELETE'){if(!includeValues.has(value))return fail(400,'invalid_request','Invalid include value');continue;}if(suffix!=='/items'||req.method!=='GET'||!['after','limit','order'].includes(key)||seen.has(key))return fail(400,'invalid_request','Unsupported or repeated conversation query parameter');seen.add(key);}
  try{const response=await env.CONVERSATION_STATE.get(env.CONVERSATION_STATE.idFromName(`${owner}:${id}`)).fetch(`https://conversation.internal${suffix}${url.search}`, { method: req.method, headers: { 'content-type': 'application/json', 'X-Agents-Owner': owner, 'X-Agents-Conversation-ID': id, ...(env.STORAGE_RESOURCE_RESERVATION?{'X-Agents-Resource-Reservation':stringifyJson(env.STORAGE_RESOURCE_RESERVATION)}:{}) }, body: input ? stringifyJson(input) : undefined });return response.status>=500?fail(503,'conversation_actor_response_failed','Conversation actor returned a failure; inspect the original request and scope before retrying'):response;}catch(error){console.error('conversation.actor_transport_failed',{conversation_id:id,owner,error:String(error)});throw new HttpError(503,'conversation_actor_transport_failed','Conversation actor transport failed');}
}
function normalize(value: unknown, maxItems=20): Json[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items: Json[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const item = cloneJson(raw) as Json;
    if(item.type===undefined&&item.role!==undefined)item.type='message'; item.id ??= uid('item');
    if (!validId(item.id) || typeof item.type !== 'string' || !itemTypes.has(item.type)) return undefined;
    if (item.type === 'message') {
      if (!['unknown', 'user', 'assistant', 'system', 'critic', 'discriminator', 'developer', 'tool'].includes(item.role)) return undefined;
      if (typeof item.content === 'string') item.content = [{ type: 'input_text', text: item.content }];
      if (!Array.isArray(item.content)) return undefined;
      item.status ??= 'completed';
      if (!['in_progress', 'completed', 'incomplete'].includes(item.status)) return undefined;
    }
    items.push(item);
  }
  return items;
}
function project(raw: Json, include: string[]): Json {
  const item = cloneJson(raw), includes = new Set(include);
  for (const [type, field, flag] of [['reasoning', 'encrypted_content', 'reasoning.encrypted_content'], ['file_search_call', 'results', 'file_search_call.results'], ['code_interpreter_call', 'outputs', 'code_interpreter_call.outputs']]) if (item.type === type && !includes.has(flag!)) delete item[field!];
  if (item.type === 'web_search_call' && !includes.has('web_search_call.action.sources') && item.action) delete item.action.sources;
  if(item.type==='computer_call_output'&&!includes.has('computer_call_output.output.image_url')&&item.output)delete item.output.image_url;
  if (item.type === 'message' && Array.isArray(item.content)) for (const part of item.content) {
    if (part.type === 'input_image' && !includes.has('message.input_image.image_url')) delete part.image_url;
    if (part.type === 'output_text' && !includes.has('message.output_text.logprobs')) delete part.logprobs;
  }
  return item;
}
export class ConversationState {
  private serial: Promise<unknown> = Promise.resolve();
  private env:Env;
  constructor(private state: DurableObjectState, private baseEnv: Env) {this.env=baseEnv;}
  fetch(req: Request): Promise<Response> {
    const next = this.serial.then(() => this.measured(req)).catch(async error=>{ if(error instanceof HttpError){if(error.code==='conversation_capacity_exceeded')return json({error:{code:error.code,type:'agents_error',message:error.message,capacity_budget:'conversation_retained_logical_bytes',capacity:await capacityUsage(this.env,req.headers.get('X-Agents-Owner')??'')}},error.status);return fail(error.status,error.code,error.message);}throw error;});
    this.serial = next.catch(() => undefined);
    return next;
  }
  private async measured(req:Request):Promise<Response>{
    const owner=req.headers.get('X-Agents-Owner');if(!owner)return fail(403,'forbidden','Owner binding required');
    let resources:ResourceReservation|undefined;const supplied=req.headers.get('X-Agents-Resource-Reservation');
    if(supplied){try{resources=parseJson(supplied) as ResourceReservation;}catch{return fail(403,'invalid_resource_grant','Invalid actor resource grant');}if(resources.owner!==owner||!await this.baseEnv.DB.prepare("SELECT id FROM usage_reservations WHERE id=? AND account_id=? AND session_id IS ? AND state='reserved'").bind(resources.id,owner,resources.sessionId).first())return fail(403,'invalid_resource_grant','Invalid actor resource grant');}
    resources??=await reserveAccountResources(this.baseEnv,owner,`conversation-actor:${crypto.randomUUID()}`);
    const scope=`conversation.${crypto.randomUUID()}`,started=Date.now();
    await requireResource(this.baseEnv,resources,`${scope}.wall`,'durable_object','wall_ms');
    this.env={...this.baseEnv,DB:meteredDatabase(this.baseEnv,resources,scope)};
    try{return await this.handle(req);}
    finally{this.env=this.baseEnv;try{await recordResource(this.baseEnv,resources,`${scope}.wall`,'durable_object','wall_ms',Date.now()-started);if(!supplied)await finishRun(this.baseEnv,resources);}catch(error){console.error('conversation.resource_reconciliation_deferred',{operation_id:resources.id,error:String(error)});}}
  }
  private async save(record:Conversation,bodies:Body[]=[],escrow?:Lease):Promise<void>{ await publish(this.env,this.state.storage,record,bodies,escrow); }
  private async append(record: Conversation, items: Json[], bodies:Body[]=[],escrow?:Lease): Promise<Response | undefined> {
    const ids = new Set(record.items);
    if (items.some(item => ids.has(item.id) || (ids.add(item.id), false))) return fail(409, 'invalid_request', 'Item id already exists in this conversation');
    for(const item of items)if(item._image_blob){if(!bodies.some(body=>body.key===`image:${item.id}`))bodies.push({key:`image:${item.id}`,value:item._image_blob});delete item._image_blob;}
    record.items.push(...items.map(item=>String(item.id)));record.revision++;
    await this.save(record,[...bodies,...items.map(item=>({key:`item:${item.id}`,value:item}))],escrow);
    return undefined;
  }
  private async visible(record: Conversation): Promise<Json[]> {
    const result: Json[] = [];
    for (const id of record.items) if (!record.tombstones.includes(id)) {
      const item = await read<Json>(this.state.storage, `item:${id}`);
      if (!item) throw new Error('conversation_item_missing');
      result.push(item);
    }
    return result;
  }
  private async handle(req: Request): Promise<Response> {
    const owner = req.headers.get('X-Agents-Owner'), url = new URL(req.url), path = url.pathname, method = req.method;
    if (!owner) return fail(403, 'forbidden', 'Owner binding required');
    await recoverCapacity(this.env,this.state.storage,owner);
    let record = await read<Conversation>(this.state.storage, 'conversation.v1');
    if(record){record.committed_responses??={};record.admitted_responses??=[];record.active_response_id??=null;record.active_session_id??=null;record.active_activated??=false;record.active_capacity_generation??=null;record.pending_expires_at_ms??=null;record.execution_hint??=null;record.quota_header_blocks??=0;}
    if (record && record.owner !== owner) return fail(404, 'not_found', 'Conversation not found');
    if(record){const pending=await this.state.storage.get<string[]>('conversation.image-delete')??[];for(const id of pending)if(record.tombstones.includes(id))await this.releaseImage(record,id);if(pending.length)await this.state.storage.delete('conversation.image-delete');}
    const input = method === 'POST' ? await body(req) : undefined;
    if (path === '/init' && method === 'POST') {
      if (record) return record.deleted ? fail(404, 'not_found', 'Conversation not found') : json(publicConversation(record));
      const metadata = input&&'metadata' in input?input.metadata:{}, items = normalize(input?.items ?? []);
      if (!input || !validId(input.id) || !validMeta(metadata) || !items || items.some(item=>serviceOwned(item.id))) return fail(400, 'invalid_request', 'Invalid conversation id, metadata or items');
      record = { id: input.id, owner, created_at: Math.floor(Date.now() / 1000), metadata, revision: 0, deleted: false, items: [], tombstones: [], committed_responses: {}, admitted_responses: [], active_response_id: null, active_session_id: null, active_activated: false, active_capacity_generation: null, pending_expires_at_ms: null, execution_hint: null, quota_header_blocks: 0 };
      return await this.append(record, items) ?? json(publicConversation(record));
    }
    if (!record) return fail(404,'not_found','Conversation not found');
    if(await this.state.storage.get('conversation.purge.v1')===true){if(method==='POST'&&['/responses/release','/responses/noappend'].includes(path)&&validId(input?.response_id))return json({id:record.id,response_id:input!.response_id,released:true});return path==='/purge'?json({id:record.id,object:'conversation.purged',purged:true}):fail(404,'not_found','Conversation not found');}
    if(record.active_response_id&&!record.active_activated&&record.pending_expires_at_ms!==null&&record.pending_expires_at_ms<=Date.now()){const lease=await knownLease(this.env,owner,record.id,record.active_response_id);if(lease)await releaseEscrow(this.env,owner,record.id,lease);this.clearLease(record);await this.save(record);}
    if (path === '/purge'||await this.state.storage.get('conversation.purge.v1')===false) {
      if (!record.deleted || record.active_response_id) return fail(409, 'conversation_purge_conflict', 'Delete the Conversation metadata and finish its active response before purging retained data');
      await this.state.storage.put('conversation.purge.v1', false);
      for(const id of record.items)await this.releaseImage(record,id);
      for (const prefix of ['item:', 'provenance:', 'admission:', 'image:']) {
        for (;;) { const keys = [...(await this.state.storage.list({ prefix, limit: 128 })).keys()]; if (!keys.length) break; await this.state.storage.delete(keys); }
      }
      await this.env.DB.prepare("UPDATE conversation_capacity_objects SET state='released',release_proof='content_removed',updated_at_ms=? WHERE account_id=? AND conversation_id=? AND object_id LIKE 'body:%' AND state IN ('reserved','retained')").bind(Date.now(),owner,record.id).run();
      record.items = []; record.tombstones = []; record.metadata = {}; record.execution_hint = null; record.committed_responses = {}; record.admitted_responses = [];
      await this.save(record); await this.state.storage.put('conversation.purge.v1', true);
      return path==='/purge'?json({ id: record.id, object: 'conversation.purged', purged: true }):fail(404,'not_found','Conversation retained data was purged');
    }
    if (record.deleted && !path.startsWith('/items') && !path.startsWith('/responses/')) return fail(404, 'not_found', 'Conversation not found');
    if (path === '/metadata') {
      if (method === 'GET') return json(publicConversation(record));
      if (method === 'POST') {
        if (!validMeta(input?.metadata)) return fail(400, 'invalid_request', 'Invalid metadata');
        record.metadata = input!.metadata;
      } else if (method === 'DELETE') { record.deleted = true; record.revision++; }
      else return fail(405, 'method_not_allowed', 'Method not allowed');
      await this.save(record);
      return method === 'DELETE' ? json({ id: record.id, object: 'conversation.deleted', deleted: true }) : json(publicConversation(record));
    }
    if (path === '/snapshot') return json({ id: record.id, revision: record.revision, items: await this.visible(record), item_provenance: await this.provenance(record.items.filter(id=>!record.tombstones.includes(id))), predecessor_response_id: record.execution_hint?.adopted_revision===record.revision?record.execution_hint.response_id:null, predecessor_session_id: record.execution_hint?.adopted_revision===record.revision?record.execution_hint.session_id:null, predecessor_agent_id: record.execution_hint?.adopted_revision===record.revision?record.execution_hint.agent_id:null, predecessor_pin_hash: record.execution_hint?.adopted_revision===record.revision?record.execution_hint.pin_hash:null });
    if (path === '/items' && method === 'POST') {
      if (record.deleted) return fail(404, 'not_found', 'Conversation not found');
      const items = normalize(input?.items);
      if (!items||items.some(item=>serviceOwned(item.id))) return fail(400, 'unresolved_item_identity', 'Server item identities require an owner-canonical reference');
      if(record.active_response_id)await rejectReservedInputs(this.env,owner,record.id,record.active_response_id,items);
      return await this.append(record, items) ?? list(await this.publicItems(items.map(item=>project(item,[...url.searchParams.getAll('include[]'),...url.searchParams.getAll('include')])),record.owner));
    }
    if (path === '/items' && method === 'GET') {
      const count = limit(url), order = url.searchParams.get('order') ?? 'desc';
      if (!count || !['asc', 'desc'].includes(order)) return fail(400, 'invalid_request', 'Invalid conversation item list parameters');
      let ids=[...record.items];if(order==='desc')ids.reverse();
      const after=url.searchParams.get('after');
      if(after){const index=ids.indexOf(after);if(index<0)return fail(400,'invalid_request','Unknown item cursor');ids=ids.slice(index+1);}
      ids=ids.filter(id=>!record.tombstones.includes(id));
      const items:Json[]=[];for(const id of ids.slice(0,count+1)){const item=await read<Json>(this.state.storage,`item:${id}`);if(!item)throw new Error('conversation_item_missing');items.push(item);}
      return list(await this.publicItems(items.slice(0,count).map(item=>project(item,[...url.searchParams.getAll('include[]'),...url.searchParams.getAll('include')])),record.owner),items.length>count);
    }
    if (path.startsWith('/items/')) {
      const id = path.slice(7);
      if (!record.items.includes(id) || record.tombstones.includes(id)) return fail(404, 'not_found', 'Conversation item not found');
      if (method === 'GET') return json((await this.publicItems([project((await read<Json>(this.state.storage, `item:${id}`))!, [...url.searchParams.getAll('include[]'),...url.searchParams.getAll('include')])],record.owner))[0]);
      if(method==='DELETE'){const image=await read(this.state.storage,`image:${id}`);if(image)await this.state.storage.put('conversation.image-delete',[id]);record.tombstones.push(id);record.revision++;await this.save(record);if(image){try{await this.releaseImage(record,id);await this.state.storage.delete('conversation.image-delete');}catch(error){console.error('conversation.image_delete_pending',{conversation_id:record.id,item_id:id,error:String(error)});}}return json(publicConversation(record));}
    }
    if (path.startsWith('/responses/')) return this.responseOperation(record, path, input);
    return fail(404, 'not_found', 'Conversation operation not found');
  }
  private busy(record: Conversation): Response {
    return json({ error: { code: 'conversation_busy', type: 'agents_error', message: 'Another response is using this conversation', active_response_id: record.active_response_id, active_session_id: record.active_session_id, activated: record.active_activated } }, 409);
  }
  private async responseOperation(record: Conversation, path: string, input: Json | undefined): Promise<Response> {
    if (!validId(input?.response_id)) return fail(400, 'invalid_request', 'Invalid response identity');
    const response = input!.response_id;
    if(record.active_response_id&&record.active_response_id!==response&&!['/responses/release','/responses/noappend'].includes(path)&&!(response in record.committed_responses&&['/responses/admit','/responses/commit','/responses/append'].includes(path)))return this.busy(record);
    if (path === '/responses/admit') {
      if (record.deleted && !record.admitted_responses.includes(response)) return fail(404, 'not_found', 'Conversation not found');
      let receipt = await read<Json>(this.state.storage, `admission:${response}`);const bodies:Body[]=[];
      if (!receipt) { receipt = { revision: record.revision, item_ids: record.items.filter(id => !record.tombstones.includes(id)), predecessor: record.execution_hint?.adopted_revision===record.revision?record.execution_hint:null }; bodies.push({key:`admission:${response}`,value:receipt}); record.admitted_responses.push(response); }
      if (!(response in record.committed_responses)) { record.active_response_id = response; if(!record.active_activated)record.pending_expires_at_ms = Date.now() + 120000; }
      if(!(response in record.committed_responses))await this.save(record,bodies);
      const items = await Promise.all((receipt.item_ids as string[]).map(id => read<Json>(this.state.storage, `item:${id}`)));
      const item_provenance=await this.provenance(receipt.item_ids);
      return json({ id: record.id, revision: receipt.revision, items, predecessor_response_id: receipt.predecessor?.response_id ?? null, predecessor_session_id: receipt.predecessor?.session_id ?? null, predecessor_agent_id: receipt.predecessor?.agent_id ?? null, predecessor_pin_hash: receipt.predecessor?.pin_hash ?? null, item_provenance });
    }
    if(path==='/responses/reserve'){
      const receipt=await read<Json>(this.state.storage,`admission:${response}`);
      if(!validId(input!.session_id)||!receipt||receipt.revision!==input!.accepted_revision||record.active_response_id!==response||response in record.committed_responses)return this.busy(record);
      const capacity=input!.capacity??{},items=normalize(capacity.input_items??[],Number.MAX_SAFE_INTEGER);
      if(!items||items.some(item=>record.items.includes(item.id)))return fail(409,'conversation_item_conflict','Invalid reserved conversation inputs');
      capacity.input_items=items;
      record.active_session_id=input!.session_id;record.active_capacity_generation??=crypto.randomUUID().replaceAll('-','');
      await this.save(record);
      const result=await reserveEscrow(this.env,record.owner,record.id,response,input!.session_id,record.active_capacity_generation,capacity);
      if(!result.reserved){await releaseEscrow(this.env,record.owner,record.id,{response_id:response,generation:record.active_capacity_generation});this.clearLease(record);record.admitted_responses=record.admitted_responses.filter(id=>id!==response);await this.save(record);const rejected=json({error:{code:'conversation_capacity_exceeded',type:'agents_error',message:'Conversation retained logical-byte capacity has been reached',capacity_budget:'conversation_retained_logical_bytes',required_bytes:result.required_bytes,available_bytes:result.available_bytes}},409);rejected.headers.set('X-Agents-Conversation-Writer-Released','true');return rejected;}
      return json({id:record.id,response_id:response,capacity_generation:result.generation,reserved:true});
    }
    if(path==='/responses/input'){
      if(!record.active_activated||record.active_response_id!==response||record.active_session_id!==input!.session_id||record.active_capacity_generation!==input!.capacity_generation||!validId(input!.submission_id))return this.busy(record);
      const request=input!.capacity??{},items=normalize(request.input_items??[],Number.MAX_SAFE_INTEGER);if(!items||items.some(item=>record.items.includes(item.id)))return fail(409,'conversation_item_conflict','Invalid additional conversation inputs');request.input_items=items;
      const ok=await extendEscrow(this.env,record.owner,record.id,{response_id:response,generation:record.active_capacity_generation},input!.submission_id,request);
      return ok?json({id:record.id,response_id:response,reserved:true}):fail(409,'conversation_capacity_exceeded','Conversation retained logical-byte capacity has been reached');
    }
    if (path === '/responses/release' || path === '/responses/noappend') {
      if(path==='/responses/noappend'&&response in record.committed_responses)return fail(409,'conversation_capacity_generation_closed','The response was already appended');
      const lease=await knownLease(this.env,record.owner,record.id,response);
      if(lease&&input!.capacity_generation!==undefined&&input!.capacity_generation!==lease.generation)return this.busy(record);
      if(lease&&!(response in record.committed_responses))await releaseEscrow(this.env,record.owner,record.id,lease);
      if(record.active_response_id===response){this.clearLease(record);await this.save(record);}
      return json({ id: record.id, response_id: response, released: true });
    }
    if (path === '/responses/activate') {
      const receipt=await read<Json>(this.state.storage,`admission:${response}`);
      if(!receipt||(input!.accepted_revision!==undefined&&receipt.revision!==input!.accepted_revision))return fail(409,'conversation_revision_mismatch','Response admission revision does not match');
      if(record.active_response_id!==response)return this.busy(record);
      const generation=input!.capacity_generation??record.active_capacity_generation;
      if(generation)await validateLease(this.env,record.owner,record.id,{response_id:response,generation},input!.session_id);
      record.active_activated = true; record.active_session_id = input!.session_id;record.pending_expires_at_ms=null;
      await this.save(record);
      return json({ id: record.id, response_id: response, session_id:input!.session_id,activated: true,capacity_generation:record.active_capacity_generation });
    }
    if (path === '/responses/append'||path==='/responses/commit') {
      if(response in record.committed_responses)return json({id:record.id,response_id:response,revision:record.committed_responses[response]});
      const items=normalize(input!.items??[],Number.MAX_SAFE_INTEGER),receipt=await read<Json>(this.state.storage,`admission:${response}`);
      if(!items)return fail(400,'invalid_request','Invalid conversation items');
      if(input!.accepted_revision!==undefined&&receipt?.revision!==input!.accepted_revision)return fail(409,'conversation_revision_mismatch','Response admission revision does not match');
      const lease=await knownLease(this.env,record.owner,record.id,response),provenance=input!.item_provenance??{},bodies:Body[]=[];
      if(lease){if(record.active_capacity_generation!==lease.generation||!record.active_activated)return this.busy(record);await validateCommit(this.env,record.owner,record.id,lease,items,provenance,input!.output_provenance);}
      for(const item of items){const source=provenance[item.id]??input!.output_provenance;if(source)bodies.push({key:`provenance:${item.id}`,value:source});if(input!.image_assets?.[item.id])bodies.push({key:`image:${item.id}`,value:input!.image_assets[item.id]});}
      record.committed_responses[response]=record.revision+1;
      record.execution_hint=receipt?.revision===record.revision&&input!.session_id&&input!.agent_id&&input!.pin_hash?{response_id:response,session_id:input!.session_id,agent_id:input!.agent_id,pin_hash:input!.pin_hash,adopted_revision:record.revision+1}:null;
      if(!input!.defer_release)this.clearLease(record);
      const error=await this.append(record,items,bodies,lease);if(error)return error;
      return json({id:record.id,response_id:response,revision:record.revision});
    }
    return fail(404, 'not_found', 'Conversation operation not found');
  }
  private async publicItems(items:Json[],owner:string):Promise<Json[]>{
    for(const item of items)if(item.type==='image_generation_call'&&item.status==='completed'&&item.result===null){const blob=await read(this.state.storage,`image:${item.id}`);if(blob)item._image_blob=blob;}
    if(!items.some(item=>item._image_blob))return items;
    const {hydrateImageItems}=await import('../tools/image.js');return hydrateImageItems(this.env,owner,items);
  }
  private async releaseImage(record:Conversation,id:string):Promise<void>{
    if(!await read(this.state.storage,`image:${id}`))return;
    await this.env.DB.batch([this.env.DB.prepare('INSERT INTO conversation_image_tombstones(account_id,conversation_id,item_id) VALUES(?,?,?) ON CONFLICT DO NOTHING').bind(record.owner,record.id,id),this.env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='conversation-artifact' AND ref_id=? AND artifact_id=?").bind(record.owner,`${record.id}:image:${await hash(stringifyJson(id))}`,id)]);
  }
  private clearLease(record:Conversation):void{record.active_response_id=null;record.active_session_id=null;record.active_activated=false;record.active_capacity_generation=null;record.pending_expires_at_ms=null;}
  private async provenance(ids:string[]):Promise<Json>{const map:Json={};for(const id of ids){const source=await read(this.state.storage,`provenance:${id}`);if(source)map[id]=source;}return map;}
}
