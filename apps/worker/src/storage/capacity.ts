import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import type { Env } from '../types.js';
import { accountEntitlement } from '../billing.js';
import { HttpError } from '../util.js';
import { readChunks,writeChunks,readChunkJson,writeChunkJson } from '../persistence.js';
import { hash,type Json } from './common.js';
import * as sql from './capacity-sql.js';
interface Payload {conversation_id:string;object_id:string;digest:string;bytes:number}
export interface Lease {response_id:string;generation:string}
interface Publication {owner:string;head:string;conversation:string;previous_digest:string|null;target_digest:string;payloads:Payload[];candidates:string[];escrow?:Lease|null}
export interface Body {key:string;value:unknown}
interface Input {id:string;body:Payload;provenance:Payload|null}
interface Terms {initial:Input[];additional:Record<string,Input[]>;request:{session_id:string;agent_id:string|null;pin_hash:string|null;profile:string|null;warmup:boolean};total_bytes:number}
interface EscrowRow {generation:string;session_id:string;fingerprint:string;terms_json:string;state:string;remaining_bytes:number}
const encoder=new TextEncoder(),intent='conversation.quota-publication.v1';
function fail(code:string):never{throw new HttpError(409,code,code.replaceAll('_',' '));}
const encoded=(value:unknown)=>encoder.encode(canonicalJson(value));
export async function capacityUsage(env:Env,owner:string):Promise<{reserved_bytes:number;retained_bytes:number;limit_bytes:number}>{
  const {tier}=await accountEntitlement(env,owner),limits={free:268435456,go:1073741824,plus:10737418240,pro:107374182400};
  const row=await env.DB.prepare('SELECT reserved_bytes,retained_bytes FROM conversation_capacity_accounts WHERE account_id=?').bind(owner).first<{reserved_bytes:number;retained_bytes:number}>();
  return {...(row??{reserved_bytes:0,retained_bytes:0}),limit_bytes:limits[tier]};
}
async function payload(conversation:string,key:string,bytes:Uint8Array):Promise<Payload>{
  const digest=await hash(bytes),object_id=`body:${key}:${digest}`;
  return {conversation_id:conversation,object_id,digest,bytes:bytes.length+encoder.encode(conversation+object_id).length+256};
}
async function headers(conversation:string,blocks:number):Promise<Payload[]>{
  return Promise.all(Array.from({length:blocks},async(_,i)=>({conversation_id:conversation,object_id:`header-block:${i}`,digest:await hash(`header-block:${i}`),bytes:4096})));
}
async function reserve(env:Env,owner:string,payloads:Payload[],adopt=false):Promise<void>{
  if(!payloads.length)return;
  await env.DB.prepare('INSERT INTO conversation_capacity_accounts(account_id) VALUES(?) ON CONFLICT(account_id) DO NOTHING').bind(owner).run();
  const limit=adopt?'9223372036854775807':String((await capacityUsage(env,owner)).limit_bytes),wire=stringifyJson(payloads);
  await env.DB.prepare(sql.reserveBatch).bind(owner,wire,String(Date.now()),limit).run();
  const rows=await env.DB.prepare("SELECT o.* FROM conversation_capacity_objects o JOIN json_each(?2) j ON o.conversation_id=json_extract(j.value,'$.conversation_id') AND o.object_id=json_extract(j.value,'$.object_id') WHERE o.account_id=?1").bind(owner,wire).all<Payload&{state:string}>();
  for(const p of payloads){const found=rows.results.find(r=>r.conversation_id===p.conversation_id&&r.object_id===p.object_id);if(!found||found.state==='released')fail('conversation_capacity_exceeded');if(found.digest!==p.digest||found.bytes!==p.bytes)fail('conversation_capacity_identity_conflict');}
}
async function commit(env:Env,owner:string,payloads:Payload[]):Promise<void>{
  if(payloads.length)await env.DB.prepare(sql.commitBatch).bind(owner,stringifyJson(payloads),String(Date.now())).run();
}
async function escrowRow(env:Env,owner:string,conversation:string,response:string):Promise<EscrowRow|null>{
  return env.DB.prepare('SELECT generation,session_id,fingerprint,terms_json,state,remaining_bytes FROM conversation_response_capacity WHERE account_id=? AND conversation_id=? AND response_id=?').bind(owner,conversation,response).first<EscrowRow>();
}
export async function knownLease(env:Env,owner:string,conversation:string,response:string):Promise<Lease|undefined>{
  const row=await escrowRow(env,owner,conversation,response);return row?{response_id:response,generation:row.generation}:undefined;
}
export async function validateLease(env:Env,owner:string,conversation:string,lease:Lease,session?:string):Promise<EscrowRow>{
  const row=await escrowRow(env,owner,conversation,lease.response_id);
  if(!row)fail('conversation_capacity_reservation_missing');
  if(row.generation!==lease.generation||row.state!=='reserved'||(session!==undefined&&row.session_id!==session))fail('conversation_capacity_generation_closed');
  return row;
}
export async function releaseEscrow(env:Env,owner:string,conversation:string,lease:Lease):Promise<void>{
  await env.DB.prepare(sql.releaseEscrow).bind(owner,conversation,lease.response_id,lease.generation,String(Date.now())).run();
}
async function removeUnpublished(storage:DurableObjectStorage,key:string):Promise<void>{
  await storage.delete(key);
  for(;;){const keys=[...(await storage.list({prefix:`${key}:`,limit:128})).keys()];if(!keys.length)return;await storage.delete(keys);}
}
async function finalize(env:Env,storage:DurableObjectStorage,p:Publication,published:boolean):Promise<void>{
  if(published){
    await commit(env,p.owner,p.payloads);
    if(p.escrow)await env.DB.prepare(sql.convertEscrow).bind(p.owner,p.conversation,p.escrow.response_id,p.escrow.generation,String(Date.now())).run();
  }else{
    for(const key of p.candidates){await removeUnpublished(storage,key);if(key.startsWith('image:'))await env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='conversation-artifact' AND ref_id=? AND artifact_id=?").bind(p.owner,`${p.conversation}:image:${await hash(stringifyJson(key.slice(6)))}`,key.slice(6)).run();}
    if(p.escrow)await env.DB.prepare(sql.rollbackEscrow).bind(p.owner,p.conversation,p.escrow.response_id,p.escrow.generation,stringifyJson(p.payloads),String(Date.now())).run();
    else await env.DB.prepare(sql.releaseBatch).bind(p.owner,stringifyJson(p.payloads),String(Date.now())).run();
  }
  await removeUnpublished(storage,intent);
}
export async function recoverCapacity(env:Env,storage:DurableObjectStorage,owner:string):Promise<void>{
  const pending=await readChunkJson<Publication>(storage,intent);if(!pending)return;
  if(pending.owner!==owner)fail('conversation_capacity_owner_mismatch');
  const bytes=await readChunks(storage,pending.head),current=bytes?await hash(bytes):null;
  if(current===pending.target_digest)return finalize(env,storage,pending,true);
  if(current===pending.previous_digest)return finalize(env,storage,pending,false);
  fail('conversation_capacity_publication_unknown');
}
async function adopt(env:Env,storage:DurableObjectStorage,record:Json):Promise<void>{
  if(record.quota_header_blocks>0)return;
  const all:Payload[]=[];
  for(const key of [...record.items.map((id:string)=>`item:${id}`),...record.items.map((id:string)=>`provenance:${id}`),...record.items.map((id:string)=>`image:${id}`),...record.admitted_responses.map((id:string)=>`admission:${id}`)]){
    const bytes=await readChunks(storage,key);if(bytes)all.push(await payload(record.id,key,bytes));
  }
  const bytes=await readChunks(storage,'conversation.v1');if(!bytes)return;
  const blocks=Math.ceil((bytes.length+encoder.encode(record.id).length+256)/4096);all.push(...await headers(record.id,blocks));
  await reserve(env,record.owner,all,true);await commit(env,record.owner,all);
}
export async function publish(env:Env,storage:DurableObjectStorage,record:Json,bodies:Body[]=[],escrow?:Lease):Promise<void>{
  await recoverCapacity(env,storage,record.owner);await removeUnpublished(storage,intent);await adopt(env,storage,record);
  for(;;){
    const bytes=encoded(record),visibility=record.items.filter((id:string)=>!record.tombstones.includes(id)).reduce((n:number,id:string)=>n+id.length+3,0),revision=20-String(record.revision).length;
    const blocks=Math.max(record.quota_header_blocks??0,Math.ceil((bytes.length+visibility+revision+encoder.encode(record.id).length+256)/4096));
    if(blocks===record.quota_header_blocks)break;record.quota_header_blocks=blocks;
  }
  const previous=await readChunks(storage,'conversation.v1'),bytes=encoded(record),payloads:Payload[]=[];
  for(const b of bodies)payloads.push(await payload(record.id,b.key,encoded(b.value)));
  payloads.push(...await headers(record.id,record.quota_header_blocks));
  const p:Publication={owner:record.owner,head:'conversation.v1',conversation:record.id,previous_digest:previous?await hash(previous):null,target_digest:await hash(bytes),payloads,candidates:bodies.map(b=>b.key),escrow};
  await writeChunkJson(storage,intent,p);
  try{
    if(escrow){
      await validateLease(env,record.owner,record.id,escrow);
      await env.DB.prepare(sql.allocateEscrow).bind(record.owner,record.id,escrow.response_id,escrow.generation,stringifyJson(payloads),String(Date.now())).run();
      const actual=await env.DB.prepare("SELECT object_id,digest,bytes,state FROM conversation_capacity_objects WHERE account_id=? AND conversation_id=? AND object_id IN (SELECT json_extract(value,'$.object_id') FROM json_each(?))").bind(record.owner,record.id,stringifyJson(payloads)).all<Json>();
      for(const expected of payloads)if(!actual.results.some(row=>row.object_id===expected.object_id&&row.digest===expected.digest&&row.bytes===expected.bytes&&row.state!=='released'))fail('conversation_capacity_envelope_exceeded');
    }else await reserve(env,record.owner,payloads);
    for(const b of bodies.filter(body=>body.key.startsWith('image:'))){const blob=b.value as Json,item=b.key.slice(6);if(blob.account_id!==record.owner||blob.kind!=='image')fail('conversation_execution_context_invalid');const ref=`${record.id}:image:${await hash(stringifyJson(item))}`;const bound=await env.DB.prepare("INSERT INTO workspace_blob_refs(account_id,kind,ref_id,object_key,artifact_id) SELECT ?1,'conversation-artifact',?2,?3,?4 WHERE EXISTS(SELECT 1 FROM workspace_blobs WHERE object_key=?3 AND account_id=?1 AND kind='image' AND status='ready' AND sha256=?5 AND archive_bytes=?6 AND content_type=?7) ON CONFLICT(account_id,kind,ref_id) DO UPDATE SET object_key=excluded.object_key").bind(record.owner,ref,blob.object_key,item,blob.sha256,blob.bytes,blob.content_type).run();if(!bound.meta.changes)fail('workspace_blob_identity_conflict');}
    await storage.transaction(async tx=>{for(const b of bodies)await writeChunks(tx,b.key,encoded(b.value));await writeChunks(tx,'conversation.v1',bytes);});
  }catch(error){await recoverCapacity(env,storage,record.owner);throw error;}
  try{await finalize(env,storage,p,true);}catch(error){console.error('conversation.capacity_commit_deferred',{conversation_id:record.id,error:String(error)});}
}
async function inputs(conversation:string,items:Json[],provenance:Json={}):Promise<Input[]>{
  const seen=new Set<string>();const result:Input[]=[];
  for(const item of items){if(typeof item.id!=='string')fail('conversation_capacity_input_identity_missing');if(seen.has(item.id))fail('conversation_item_conflict');seen.add(item.id);result.push({id:item.id,body:await payload(conversation,`item:${item.id}`,encoded(item)),provenance:provenance[item.id]?await payload(conversation,`provenance:${item.id}`,encoded(provenance[item.id])):null});}
  if(Object.keys(provenance).some(id=>!seen.has(id)))fail('conversation_execution_context_invalid');return result;
}
function quote(owner:string,conversation:string,response:string,terms:Terms):number{
  const size=(v:unknown)=>encoded(v).length,minId=Math.min(response.length+5,68),maxId=Math.max(response.length+47,74),wire=terms.request.warmup?2:4194304,count=terms.request.warmup?0:Math.floor((4194304-1)/(size({id:'x'.repeat(minId),type:''})+1)),ids=Math.min(count*maxId,wire),claims=[...terms.initial,...Object.values(terms.additional).flat()];
  const known=claims.reduce((n,c)=>n+c.body.bytes+(c.provenance?.bytes??0),0),knownIds=claims.reduce((n,c)=>n+c.id.length+3,0);
  const normalization=size({status:'completed'})-1+size([{type:'input_text',text:''}])-2;
  const output=wire+ids+count*(conversation.length+'body:item::'.length+64+256+normalization);
  const source={source_session_id:terms.request.session_id,response_id:response,provider_binding:'f'.repeat(64)};
  const provenance=count*(size(source)+conversation.length+'body:provenance::'.length+64+256)+ids;
  const imageMin=size({id:'x'.repeat(minId),type:'image_generation_call',result:null}),imageCount=Math.min(count,128,Math.floor((wire-1)/(imageMin+1)));
  const imageRef={account_id:owner,object_key:`owner-blobs/${'f'.repeat(64)}/image/${'f'.repeat(64)}/00000000-0000-0000-0000-000000000000`,sha256:'f'.repeat(64),bytes:16777216,content_type:'image/jpeg',kind:'image'};
  const image=imageCount*(size(imageRef)+conversation.length+'body:image::'.length+64+256)+Math.min(imageCount*maxId,wire);
  const agent=terms.request.agent_id??'a'.repeat(128),pin=terms.request.pin_hash??'p'.repeat(256),digits='18446744073709551615';
  const metadata=`{"committed_responses":{${stringifyJson(response)}:${digits}},"execution_hint":{"response_id":${stringifyJson(response)},"session_id":${stringifyJson(terms.request.session_id)},"agent_id":${stringifyJson(agent)},"pin_hash":${stringifyJson(pin)},"adopted_revision":${digits}},"quota_header_blocks":${digits},"revision":${digits}}`;
  const header=(Math.ceil((2*(knownIds+ids+3*count)+encoder.encode(metadata).length)/4096)+1)*4096;
  return known+output+image+provenance+header;
}
export async function reserveEscrow(env:Env,owner:string,conversation:string,response:string,session:string,generation:string,request:Json):Promise<{generation:string;required_bytes:number;available_bytes:number;reserved:boolean}>{
  const initial=await inputs(conversation,request.input_items??[],request.input_provenance??{}),existing=await escrowRow(env,owner,conversation,response);
  if(existing){const terms=parseJson(existing.terms_json) as Terms;if(existing.generation!==generation||existing.session_id!==session||existing.state!=='reserved')fail('conversation_capacity_generation_closed');validateInputs(terms,initial);return {generation,reserved:true,required_bytes:terms.total_bytes,available_bytes:0};}
  const terms:Terms={initial,additional:{},request:{session_id:session,agent_id:request.agent_id??null,pin_hash:request.pin_hash??null,profile:request.profile??null,warmup:request.warmup??false},total_bytes:0};terms.total_bytes=quote(owner,conversation,response,terms);
  const fingerprint=await hash(encoded(terms));await env.DB.prepare('INSERT INTO conversation_capacity_accounts(account_id) VALUES(?) ON CONFLICT(account_id) DO NOTHING').bind(owner).run();
  const usage=await capacityUsage(env,owner);
  await env.DB.prepare(sql.prepareEscrow).bind(owner,conversation,response,generation,session,fingerprint,stringifyJson(terms),String(terms.total_bytes),String(Date.now()),String(usage.limit_bytes)).run();
  const row=await escrowRow(env,owner,conversation,response);return {generation,reserved:!!row,required_bytes:terms.total_bytes,available_bytes:Math.max(0,usage.limit_bytes-usage.reserved_bytes-usage.retained_bytes)};
}
function validateInputs(terms:Terms,incoming:Input[]):void{
  const allowed=[...terms.initial,...Object.values(terms.additional).flat()];
  for(const required of terms.initial)if(!incoming.some(c=>stringifyJson(c)===stringifyJson(required)))fail('conversation_capacity_input_changed');
  for(const c of incoming)if(!allowed.some(a=>stringifyJson(c)===stringifyJson(a)))fail('conversation_capacity_input_unreserved');
}
export async function extendEscrow(env:Env,owner:string,conversation:string,lease:Lease,submission:string,request:Json):Promise<boolean>{
  const row=await validateLease(env,owner,conversation,lease),terms=parseJson(row.terms_json) as Terms,incoming=await inputs(conversation,request.input_items??[],request.input_provenance??{});
  if(terms.additional[submission]){if(stringifyJson(terms.additional[submission])!==stringifyJson(incoming))fail('conversation_capacity_input_changed');return true;}
  const ids=new Set([...terms.initial,...Object.values(terms.additional).flat()].map(c=>c.id));if(incoming.some(c=>ids.has(c.id)))fail('conversation_item_conflict');
  const old=terms.total_bytes;terms.additional[submission]=incoming;terms.total_bytes=quote(owner,conversation,lease.response_id,terms);const wire=stringifyJson(terms),limit=(await capacityUsage(env,owner)).limit_bytes;
  await env.DB.prepare(sql.extendEscrow).bind(owner,conversation,lease.response_id,lease.generation,String(terms.total_bytes-old),wire,String(Date.now()),row.terms_json,String(limit)).run();
  return (await escrowRow(env,owner,conversation,lease.response_id))?.terms_json===wire;
}
export async function validateCommit(env:Env,owner:string,conversation:string,lease:Lease,items:Json[],provenance:Json={},outputSource?:Json):Promise<void>{
  const row=await validateLease(env,owner,conversation,lease),terms=parseJson(row.terms_json) as Terms,claims=[...terms.initial,...Object.values(terms.additional).flat()],ids=new Set(claims.map(c=>c.id));
  validateInputs(terms,await inputs(conversation,items.filter(item=>ids.has(item.id)),Object.fromEntries(Object.entries(provenance).filter(([id])=>ids.has(id)))));
  const outputs=items.filter(item=>!ids.has(item.id));
  const minId=Math.min(lease.response_id.length+5,68),maxId=Math.max(lease.response_id.length+47,74),maxItems=Math.floor((4194304-1)/(encoded({id:'x'.repeat(minId),type:''}).length+1));
  if((terms.request.warmup&&outputs.length)||outputs.length>maxItems||encoded(outputs).length>4194304)fail('response_output_limit');
  for(const item of outputs){if(typeof item.id!=='string'||item.id.length<minId||item.id.length>maxId||typeof item.type!=='string'||!(item.id.startsWith(`msg_${lease.response_id}_`)&&/^\d{1,20}$/.test(item.id.slice(lease.response_id.length+5))||item.id.startsWith(`fc_${lease.response_id}_`)&&/^\d{1,20}$/.test(item.id.slice(lease.response_id.length+4))||item.id.startsWith(`item_${lease.response_id}_`)&&/^\d{1,20}_\d{1,20}$/.test(item.id.slice(lease.response_id.length+6))||/^(?:hosted|discovery|mcp|mcpr|mcpl|prog|progout|pcall|presult)_[0-9a-f]{64}$/.test(item.id)))fail('invalid_canonical_output_id');}
  for(const source of [...Object.entries(provenance).filter(([id])=>!ids.has(id)).map(([,v])=>v),...(outputSource?[outputSource]:[])])if(source.source_session_id!==row.session_id||source.response_id!==lease.response_id||(source.provider_binding!==null&&source.provider_binding!==undefined&&!/^[0-9a-fA-F]{64}$/.test(source.provider_binding)))fail('conversation_execution_context_invalid');
}

export async function rejectReservedInputs(env:Env,owner:string,conversation:string,response:string,items:Json[]):Promise<void>{
  const row=await escrowRow(env,owner,conversation,response);if(!row||row.state!=='reserved')return;
  const terms=parseJson(row.terms_json) as Terms,ids=new Set([...terms.initial,...Object.values(terms.additional).flat()].map(c=>c.id));
  if(items.some(item=>ids.has(item.id)))fail('conversation_item_reserved');
}
