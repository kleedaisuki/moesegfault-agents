import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import type { Env } from '../types.js';
import { reserveAccountResources, requireResource, recordResource, finishRun, registerStorageObject, removeStorageObject, meteredDatabase } from '../billing.js';
import { settleFileFunding } from './file-funding.js';
import { closeVectorClock } from './vector-clock.js';
import { enqueue, profile } from './ingest.js';
import type { Json } from './common.js';
export async function storageMaintenance(env: Env): Promise<void> {
  await recoverFiles(env);
  await expireStores(env);
  await cleanupVectors(env);
  await settleFileFunding(env);
  const jobs=await env.DB.prepare("SELECT account_id,vector_store_id,file_id,generation FROM vector_store_files WHERE status='in_progress' AND funding_blocked=0 AND removed_at IS NULL AND retry_at<=? AND lease_until<=? ORDER BY retry_at,vector_store_id,file_id LIMIT 32").bind(Date.now(),Date.now()).all<Json>();
  await Promise.all(jobs.results.map(async row=>{try{await enqueue(env,{owner:row.account_id,store:row.vector_store_id,file:row.file_id,generation:row.generation});}catch(error){console.error('file_search.scheduler_deferred',{file_id:row.file_id,error:String(error)});}}));
}
async function recoverFiles(env:Env):Promise<void>{
  const rows=await env.DB.prepare("SELECT * FROM space_files WHERE status IN ('uploading','deleting') AND recovery_at_ms<=? ORDER BY recovery_at_ms,id LIMIT 32").bind(Date.now()).all<Json>();
  for(const row of rows.results){
    try{
      await env.DB.prepare('UPDATE space_files SET recovery_at_ms=?,recovery_attempts=recovery_attempts+1 WHERE id=? AND account_id=?').bind(Date.now()+30000,row.id,row.account_id).run();
      if(row.status==='deleting'){
        if(await env.DB.prepare('SELECT file_id FROM file_attachment_pins WHERE file_id=? LIMIT 1').bind(row.id).first())continue;
        if(row.blob_key)await env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND kind='space-file' AND ref_id=?").bind(row.account_id,row.id).run();
        else{await env.WORKSPACES.delete(row.object_key);await removeStorageObject(env,row.object_key);}
        await env.DB.prepare("UPDATE space_files SET status=CASE deletion_reason WHEN 'upload_abort' THEN 'failed' ELSE 'deleted' END,updated_at_ms=? WHERE id=? AND account_id=? AND status='deleting'").bind(Date.now(),row.id,row.account_id).run();continue;
      }
      const existing=await env.DB.prepare('SELECT CAST(reserved_microusd AS TEXT) reserved_microusd FROM usage_reservations WHERE id=? AND account_id=?').bind(row.reservation_id,row.account_id).first<{reserved_microusd:string}>();
      if(!existing){await env.DB.prepare("UPDATE space_files SET status='failed',upload_outcome='failed',upload_operations=0,updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading' AND upload_outcome='pending'").bind(Date.now(),row.id,row.account_id).run();continue;}
      const reservation={id:row.reservation_id,owner:row.account_id,sessionId:null,runId:row.reservation_id,reservedMicrousd:existing.reserved_microusd,resourcePricingJson:env.RESOURCE_PRICING_JSON};
      if(row.upload_outcome==='stored'){
        await recordResource(env,reservation,'file.upload','r2_operation','class_a',1);await registerStorageObject(env,row.account_id,null,row.object_key,row.bytes,row.created_at_ms);await finishRun(env,reservation);await env.DB.prepare("UPDATE space_files SET status='processed',updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(Date.now(),row.id,row.account_id).run();continue;
      }
      const dispatch=await env.DB.prepare("SELECT event_key FROM resource_observations WHERE run_id=? AND account_id=? AND event_key='file.upload'").bind(row.reservation_id,row.account_id).first();
      if(row.upload_outcome==='failed'||!dispatch){
        await recordResource(env,reservation,'file.upload','r2_operation','class_a',row.upload_operations??0);await finishRun(env,reservation);await env.DB.prepare("UPDATE space_files SET status='deleting',deletion_reason='upload_abort',updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(Date.now(),row.id,row.account_id).run();continue;
      }
      const event=`file.recovery:${crypto.randomUUID()}`;
      await requireResource(env,reservation,event,'r2_operation','class_b');
      const object=await env.WORKSPACES.head(row.object_key);
      await recordResource(env,reservation,event,'r2_operation','class_b',1);
      if(object&&object.size===row.bytes&&object.customMetadata?.sha256===row.sha256){
        await recordResource(env,reservation,'file.upload','r2_operation','class_a',1);
        await registerStorageObject(env,row.account_id,null,row.object_key,row.bytes,row.created_at_ms);
        await finishRun(env,reservation);
        await env.DB.prepare("UPDATE space_files SET status='processed',upload_outcome='stored',upload_operations=1,updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading'").bind(Date.now(),row.id,row.account_id).run();
      }else{
        await env.DB.prepare("UPDATE space_files SET status='deleting',deletion_reason='upload_abort',updated_at_ms=? WHERE id=? AND account_id=? AND status='uploading' AND upload_outcome!='stored'").bind(Date.now(),row.id,row.account_id).run();
        await finishRun(env,reservation);
      }
    }catch(error){console.error('space.recovery_deferred',{file_id:row.id,error:String(error)});}
  }
}
async function expireStores(env:Env):Promise<void>{
  await env.DB.prepare("UPDATE vector_stores SET status='expired' WHERE status IN ('completed','in_progress') AND expires_after_days IS NOT NULL AND last_active_at+expires_after_days*86400000<=?").bind(Date.now()).run();
}
async function cleanupVectors(env:Env):Promise<void>{
  const rows=await env.DB.prepare('SELECT * FROM file_search_cleanup_jobs WHERE retry_at<=? AND lease_until<=? ORDER BY retry_at,vector_store_id,file_id LIMIT 16').bind(Date.now(),Date.now()).all<Json>();
  for(const row of rows.results){
    const lease=crypto.randomUUID(),now=Date.now();
    const claim=await env.DB.prepare('UPDATE file_search_cleanup_jobs SET lease_id=?,lease_until=?,retry_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_until<=? RETURNING file_id').bind(lease,now+120000,now+120000,row.account_id,row.vector_store_id,row.file_id,row.generation,now).first();if(!claim)continue;
    try{
      const resources=await reserveAccountResources(env,row.account_id,`file-cleanup:${lease}`),db=meteredDatabase(env,resources,`file.cleanup.${lease}`);
      const chunks=await db.prepare('SELECT chunk_id,vector_status FROM file_search_chunks WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? ORDER BY ordinal LIMIT 128').bind(row.account_id,row.vector_store_id,row.file_id,row.generation).all<{chunk_id:string;vector_status:string}>();
      const removable=chunks.results.filter(c=>['pending','embedding','embedded'].includes(c.vector_status)).map(c=>c.chunk_id),uploaded=chunks.results.filter(c=>!['pending','embedding','embedded'].includes(c.vector_status));
      if(uploaded.length){
        const p=profile(env,row.service_profile_json),vector=env[p.vector_binding] as VectorizeIndex,a=p.query_allocation;
        await requireResource(env,resources,'vector.existing',a.resource,a.unit);const before=await vector.getByIds(uploaded.map(c=>c.chunk_id));await recordResource(env,resources,'vector.existing',a.resource,a.unit,uploaded.length*p.embedding.dimensions);
        const existing=new Set(before.map(c=>c.id)),deletable=uploaded.filter(c=>c.vector_status!=='upserting'||existing.has(c.chunk_id)).map(c=>c.chunk_id);
        if(deletable.length){
          const allocation=p.upsert_allocation;await requireResource(env,resources,'vector.delete',allocation.resource,allocation.unit);await vector.deleteByIds(deletable);await recordResource(env,resources,'vector.delete',allocation.resource,allocation.unit,deletable.length*p.embedding.dimensions);
          await requireResource(env,resources,'vector.removed',a.resource,a.unit);const after=await vector.getByIds(deletable);await recordResource(env,resources,'vector.removed',a.resource,a.unit,deletable.length*p.embedding.dimensions);const remaining=new Set(after.map(c=>c.id));removable.push(...deletable.filter(id=>!remaining.has(id)));
        }
      }
      if(removable.length)await db.prepare('DELETE FROM file_search_chunks WHERE account_id=?1 AND vector_store_id=?2 AND file_id=?3 AND generation=?4 AND chunk_id IN (SELECT value FROM json_each(?5)) AND EXISTS(SELECT 1 FROM file_search_cleanup_jobs j WHERE j.account_id=?1 AND j.vector_store_id=?2 AND j.file_id=?3 AND j.generation=?4 AND j.lease_id=?6)').bind(row.account_id,row.vector_store_id,row.file_id,row.generation,stringifyJson(removable),lease).run();
      const remaining=await db.prepare('SELECT COUNT(*) count FROM file_search_chunks WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=?').bind(row.account_id,row.vector_store_id,row.file_id,row.generation).first<{count:number}>();
      if(!remaining?.count){await closeVectorClock({...env,DB:db},row.account_id,row.vector_store_id,row.file_id,row.generation);await db.batch([db.prepare('DELETE FROM file_search_extractions WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=?').bind(row.account_id,row.vector_store_id,row.file_id,row.generation),db.prepare('DELETE FROM file_search_cleanup_jobs WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?').bind(row.account_id,row.vector_store_id,row.file_id,row.generation,lease)]);}
      await db.prepare('UPDATE file_search_cleanup_jobs SET lease_id=NULL,lease_until=0,retry_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?').bind(Date.now()+30000,row.account_id,row.vector_store_id,row.file_id,row.generation,lease).run();
      await finishRun(env,resources);
    }catch(error){console.error('file_search.cleanup_deferred',{file_id:row.file_id,error:String(error)});await env.DB.prepare('UPDATE file_search_cleanup_jobs SET lease_id=NULL,lease_until=0,retry_at=? WHERE account_id=? AND vector_store_id=? AND file_id=? AND generation=? AND lease_id=?').bind(Date.now()+30000,row.account_id,row.vector_store_id,row.file_id,row.generation,lease).run();}
  }
  await env.DB.prepare("UPDATE vector_stores SET status='deleted' WHERE status='deleting' AND NOT EXISTS(SELECT 1 FROM file_search_cleanup_jobs j WHERE j.vector_store_id=vector_stores.id)").run();
}

