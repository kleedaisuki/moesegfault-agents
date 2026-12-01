import type { Env } from './types.js';
import type { Value } from './provider.js';
import { canonicalJson, cloneJson, parseJson, stringifyJson } from './json.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import { HttpError, sha256hex } from './util.js';
import { finishRun, recordResource, requireD1, requireResource, registerStorageObject, removeStorageObject, type ResourceReservation } from './billing.js';
import { legacyReceiptBase, restoreLegacyImageHold } from './tools/image-legacy.js';

const prefix = 'legacy:image-handoff:';
function fail(code: string): never { throw new HttpError(409, code); }

export function closedLegacyImageTerminal(run: Value, data: Value): boolean {
  const response = run.response, lifecycle = response?.image_lifecycle;
  if (!lifecycle?.prepared || !lifecycle.operations?.length || lifecycle.operations.length > 128
    || !response.request.store || response.deleted || response.conversation || response.programmatic
    || !lifecycle.original_closed && lifecycle.observation || lifecycle.delivery || lifecycle.delivery_id
    || !run.terminal || run.terminal.id !== response.id || run.terminal.status !== 'completed'
    || run.terminal_error || response.cancel_requested || response.incomplete_reason
    || run.pending_completion || run.pending_compaction || run.provider_in_flight || run.compaction_in_flight
    || data.pending?.length || response.awaiting_calls?.length || response.general_pending_calls?.length
    || !Number.isSafeInteger(run.ended_at_ms) || run.ended_at_ms < run.started_at_ms
    || data.record.pinned.workspace || data.record.pinned.model.protocol === 'responses'
    || data.record.pinned.tools?.length || data.record.configuration?.tools?.length
    || !Array.isArray(response.bound_tools) || response.bound_tools.some((binding: Value) => binding.tool?.kind !== 'image')
    || !data.image_handoffs?.some((entry: Value) => entry.response_id === response.id && !entry.observation)
    || canonicalJson(run.terminal.output) !== canonicalJson(response.output)) return false;
  const operations: Value[] = lifecycle.operations, executions = operations.map(operation => operation.plan?.execution);
  return new Set(executions).size === executions.length && (run.tool_dispatches ?? []).every((key: string) => executions.includes(key))
    && operations.every(operation => !operation.transferred && !operation.finished && operation.receipt == null && operation.attempt === 0 && operation.funded && !operation.funding_rejected && operation.plan.owner === data.record.owner_id
      && operation.plan.session === data.record.id && operation.plan.response === response.id && operation.assets?.length > 0
      && operation.assets.length <= operation.plan.slots && operation.plan.slots <= 4);
}

async function funding(env: Env, plan: Value): Promise<{resource: ResourceReservation; state: string}> {
  const id = `image-cleanup:${await sha256hex(stringifyJson([plan.owner, plan.session, plan.response, plan.execution]))}`;
  const row = await env.DB.prepare('SELECT request_hash,state,idempotency_key,CAST(reserved_microusd AS TEXT) amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id IS NULL').bind(id, plan.owner).first<Value>();
  if (!row || row.idempotency_key !== id || canonicalJson(parseJson(row.request_hash)) !== canonicalJson(plan) || row.amount !== String(plan.budget_microusd) || !['reserved','settled'].includes(row.state)) fail('image_cleanup_funding_conflict');
  return {state:row.state,resource:{id,owner:plan.owner,sessionId:null,runId:id,reservedMicrousd:row.amount,resourcePricingJson:stringifyJson(plan.pricing)}};
}

async function verifyImageOperations(env: Env, storage: DurableObjectStorage, data: Value, response: Value): Promise<Value | undefined> {
  for (const operation of response.image_lifecycle.operations) {
    const { state } = await funding(env, operation.plan);
    if (state !== 'reserved' && !operation.transferred) return;
    const manifest = await readChunkJson<Value>(storage, `hosted:image:${operation.plan.execution}`);
    if (!manifest || manifest.result?.status !== 'completed' || !manifest.settled || manifest.failure) return;
    const ctx = {env,owner:data.record.owner_id,sessionId:data.record.id};
    const hold = await restoreLegacyImageHold(ctx, operation.plan.execution, manifest.hold);
    if (hold && await env.DB.prepare('SELECT state FROM usage_reservations WHERE id=? AND account_id=?').bind(hold.id,ctx.owner).first('state') !== 'settled') return;
    const item = `hosted_${await sha256hex(operation.plan.execution)}`;
    for (const asset of operation.assets) {
      const image = response.images?.find((value: Value) => value.item_id === asset.item_id && value.partial_index === asset.partial_index);
      if (asset.item_id !== item || asset.artifact_id !== `${item}:${asset.partial_index == null ? 'result' : `partial:${asset.partial_index}`}` || canonicalJson(image?.blob) !== canonicalJson(asset.blob)) return;
      if (!await env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND sha256=? AND archive_bytes=? AND content_type=? AND kind='image' AND status='ready'").bind(ctx.owner,asset.blob.object_key,asset.blob.sha256,asset.blob.bytes,asset.blob.content_type).first()) return;
    }
  }
  return {};
}

export async function legacyImageTerminal(env: Env, storage: DurableObjectStorage, data: Value, run: Value): Promise<Value | undefined> {
  return closedLegacyImageTerminal(run,data) ? verifyImageOperations(env,storage,data,run.response) : undefined;
}

export async function queueLegacyImageHandoff(storage: DurableObjectStorage, run: Value): Promise<void> {
  if (!run.response?.image_lifecycle) return;
  const key = prefix + run.response.id;
  if (await storage.get(key)) return;
  const record=`legacy:image-handoff-state:${run.response.id}`;
  if ((await readChunkJson<Value>(storage,record))?.finished) return;
  await writeChunkJson(storage,record,{response_id:run.response.id,operations:cloneJson(run.response.image_lifecycle.operations)});
  await storage.put(key,{record});
}

async function cleanupReceipts(env: Env, storage: DurableObjectStorage, operation: Value, resource: ResourceReservation, persist: () => Promise<void>): Promise<void> {
  if (operation.receipts_cleaned) return;
  const manifest = await readChunkJson<Value>(storage,`hosted:image:${operation.plan.execution}`);
  if (!manifest || manifest.result?.status !== 'completed') fail('image_handoff_manifest_missing');
  operation.cleanup_attempt = (operation.cleanup_attempt ?? manifest.provider_io_attempt ?? 0) + 1;
  await persist();
  for (const retained of manifest.provider_replies ?? []) {
    const base = await legacyReceiptBase(resource.owner,operation.plan.execution,retained.receipt);
    for (let index=0;index<retained.receipt.chunks;index++) {
      const key = `${base}/${String(index).padStart(2,'0')}`;
      const event = `image-cleanup:${retained.sequence}:${operation.cleanup_attempt}:head:${index}`;
      await requireResource(env,resource,event,'r2_operation','class_b');
      const object = await env.WORKSPACES.head(key);
      await recordResource(env,resource,event,'r2_operation','class_b',1);
      if (object) await registerStorageObject(env,resource.owner,null,key,object.size,object.uploaded.getTime());
      await env.WORKSPACES.delete(key); await removeStorageObject(env,key);
    }
    const descriptor = {version:retained.receipt.version,owner_sha256:retained.receipt.owner_sha256,operation_sha256:retained.receipt.operation_sha256,sha256:retained.receipt.sha256,bytes:retained.receipt.bytes,chunks:retained.receipt.chunks,meta:retained.receipt.meta};
    await env.DB.prepare('UPDATE provider_response_frames SET deleted=1 WHERE account_id=? AND operation_id=? AND receipt_id=?').bind(resource.owner,operation.plan.execution,await sha256hex(stringifyJson(descriptor))).run();
  }
  await env.DB.prepare("UPDATE provider_response_operations SET state='released',capacity_bytes=0,expires_at_ms=NULL,updated_at_ms=? WHERE account_id=? AND operation_id=? AND NOT EXISTS(SELECT 1 FROM provider_response_frames WHERE account_id=? AND operation_id=? AND deleted=0)").bind(Date.now(),resource.owner,operation.plan.execution,resource.owner,operation.plan.execution).run();
  operation.receipts_cleaned=true;await persist();
}

async function transfer(env: Env, operation: Value, resource: ResourceReservation, persist: () => Promise<void>): Promise<void> {
  const plan=operation.plan;
  if (!operation.transfer_receipt) {
    operation.attempt++;await persist();
    const event=`handoff:${operation.attempt}`,started=Date.now();
    await requireD1(env,resource,event);await requireResource(env,resource,`${event}:wall`,'durable_object','wall_ms');
    const closed=await env.DB.prepare("SELECT COALESCE(execution_generation,'legacy') generation FROM usage_reservations WHERE id=? AND account_id=? AND session_id=? AND idempotency_key LIKE 'run:%' AND execution_finished_at IS NOT NULL").bind(plan.response,plan.owner,plan.session).all<Value>();
    if (!closed.results.length) fail('image_execution_not_finished');
    const sources=await env.DB.prepare("SELECT f.ref_id,f.artifact_id,f.execution_generation,b.account_id,b.object_key,b.sha256,b.archive_bytes AS bytes,b.content_type,b.kind FROM workspace_blob_refs f JOIN workspace_blobs b ON b.object_key=f.object_key WHERE f.account_id=? AND f.session_id=? AND f.response_id=? AND f.execution_id=? AND f.kind='image-execution' AND b.kind='image' AND b.status='ready' LIMIT 5").bind(plan.owner,plan.session,plan.response,plan.execution).all<Value>();
    const generation=closed.results[0].generation,statements:D1PreparedStatement[]=[];
    if (sources.results.length) for (const asset of operation.assets) {
      const source=sources.results.find((value: Value)=>value.artifact_id===asset.artifact_id);
      const {blob}=asset;
      if (!source || source.execution_generation!==generation || ['account_id','object_key','sha256','bytes','content_type','kind'].some(key=>source[key]!==blob[key])) fail('image_execution_slot_conflict');
      const id=`image:${await sha256hex(stringifyJson([plan.response,asset.artifact_id]))}`;
      statements.push(env.DB.prepare("INSERT INTO workspace_blob_refs(account_id,kind,ref_id,object_key,response_id) SELECT ?1,'response-artifact',?2,?3,?4 WHERE EXISTS(SELECT 1 FROM workspace_blob_refs WHERE account_id=?1 AND kind='image-execution' AND ref_id=?5 AND object_key=?3 AND session_id=?6 AND response_id=?4 AND execution_id=?7 AND artifact_id=?8 AND execution_generation=?9) AND NOT EXISTS(SELECT 1 FROM response_blob_tombstones WHERE account_id=?1 AND response_id=?4) ON CONFLICT(account_id,kind,ref_id) DO NOTHING").bind(plan.owner,id,blob.object_key,plan.response,source.ref_id,plan.session,plan.execution,asset.artifact_id,generation));
    }
    if (sources.results.length!==0 && sources.results.length!==operation.assets.length) fail('image_execution_slot_conflict');
    statements.push(env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=?1 AND kind='image-execution' AND session_id=?2 AND response_id=?3 AND execution_id=?4 AND execution_generation=?5 AND EXISTS(SELECT 1 FROM usage_reservations WHERE id=?3 AND account_id=?1 AND session_id=?2 AND idempotency_key LIKE 'run:%' AND execution_finished_at IS NOT NULL AND COALESCE(execution_generation,'legacy')=?5)").bind(plan.owner,plan.session,plan.response,plan.execution,generation));
    const results=[closed,sources,...await env.DB.batch(statements)];
    operation.transfer_receipt={event,read:results.reduce((n,r)=>n+(r.meta.rows_read??0),0),written:results.reduce((n,r)=>n+(r.meta.rows_written??0),0),started,ended:Date.now()};
    operation.transferred=true;await persist();
  }
  const receipt=operation.transfer_receipt;
  await recordResource(env,resource,`${receipt.event}:read`,'d1','rows_read',receipt.read);
  await recordResource(env,resource,`${receipt.event}:write`,'d1','rows_written',receipt.written);
  await recordResource(env,resource,`${receipt.event}:wall`,'durable_object','wall_ms',Math.max(0,receipt.ended-receipt.started));
  await finishRun(env,resource);operation.finished=true;await persist();
}

export async function reconcileLegacyImageHandoffs(env: Env, storage: DurableObjectStorage, data: Value): Promise<boolean> {
  let pending=false;
  for (const entry of data.image_handoffs ?? []) {
    if (data.run?.id===entry.response_id || data.run?.response_id===entry.response_id || data.run?.response?.id===entry.response_id) continue;
    const completed=await readChunkJson<Value>(storage,`legacy:image-handoff-state:${entry.response_id}`);
    if (completed?.finished) {data.image_handoffs=data.image_handoffs.filter((current: Value)=>current.response_id!==entry.response_id);continue;}
    if (await storage.get(prefix+entry.response_id)) continue;
    const response=await readChunkJson<Value>(storage,`response:${entry.response_id}`);
    if (!response || response.status!=='completed' || !response.image_lifecycle) continue;
    const parent=await env.DB.prepare("SELECT execution_finished_at FROM usage_reservations WHERE id=? AND account_id=? AND session_id=? AND idempotency_key LIKE 'run:%' AND execution_finished_at IS NOT NULL").bind(entry.response_id,data.record.owner_id,data.record.id).first<Value>();
    const retainedRun={id:response.id,response,terminal:{id:response.id,status:'completed',output:response.output},started_at_ms:0,ended_at_ms:parent?.execution_finished_at,tool_dispatches:response.image_lifecycle.operations?.map((operation: Value)=>operation.plan.execution)};
    if (!parent || !closedLegacyImageTerminal(retainedRun,data)) {pending=true;continue;}
    try {if (await verifyImageOperations(env,storage,data,response)) await queueLegacyImageHandoff(storage,retainedRun);else pending=true;}
    catch (error) {pending=true;console.error('legacy.image_handoff_validation_pending',{response_id:entry.response_id,error:String(error)});}
  }
  for (const [indexKey,index] of await storage.list<{record:string}>({prefix,limit:16})) {
    const key=index.record,handoff=await readChunkJson<Value>(storage,key);
    if (data.run?.id===handoff.response_id || data.run?.response_id===handoff.response_id || data.run?.response?.id===handoff.response_id) {pending=true;continue;}
    try {
      for (const operation of handoff.operations) {
        if (operation.finished) continue;
        const {resource,state}=await funding(env,operation.plan);
        if (state==='settled' && operation.transferred) {operation.finished=true;await writeChunkJson(storage,key,handoff);continue;}
        if (state!=='reserved') fail('image_cleanup_funding_finalized');
        const persist=()=>writeChunkJson(storage,key,handoff);
        await cleanupReceipts(env,storage,operation,resource,persist);await transfer(env,operation,resource,persist);
      }
      handoff.finished=true;await writeChunkJson(storage,key,handoff);
      await storage.delete(indexKey);
      data.image_handoffs=(data.image_handoffs??[]).filter((entry: Value)=>entry.response_id!==handoff.response_id);
    } catch (error) {pending=true;console.error('legacy.image_handoff_pending',{response_id:handoff.response_id,error:String(error)});}
  }
  return pending;
}
