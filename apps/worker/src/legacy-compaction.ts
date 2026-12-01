import type { Env } from './types.js';
import type { Value, Usage } from './provider.js';
import { cloneJson, canonicalJson, parseJson, numberSource } from './json.js';
import { settleRun, type ResourceReservation, type RunReservation } from './billing.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import { HttpError, sha256hex } from './util.js';
import { projectLegacyNativeCompaction, type LegacyNativeCompactionProjection } from './legacy-native-compaction.js';

export interface LegacyCompactionAdoption {
  version:1;
  source_hash:string;
  original_run:Value;
  run:Value;
  response:Value;
  messages:Value[];
  input_tokens:0;
  measured_messages:0;
  compact_count:number;
  compaction_source_end:number;
  next_completion_event:string;
  run_resource:ResourceReservation;
  model_settled:boolean;
  reservation:RunReservation;
}

function nonempty(value:Value):boolean {
  if(value==null||value===false)return false;
  return typeof value!=='object'||Object.values(value).some(nonempty);
}

export function legacyCompactionBlocker(data:Value):string|undefined {
  const run=data.run,response=run?.response,summary=run?.pending_compaction;
  if(!summary)return 'legacy_compaction_not_known';
  if(!response?.id||!response.request||!run.admitted)return 'legacy_compaction_continuation_missing';
  if(run.pending_completion||run.provider_in_flight||run.compaction_in_flight)return 'legacy_compaction_phase_conflict';
  const native=data.record?.pinned?.model?.protocol==='responses';
  if(run.native_input||native!==!!data.native_context||native!==Array.isArray(run.compaction_tail?.native))return 'legacy_compaction_native_projection_pending';
  if(nonempty(data.pending)||nonempty(run.tool_dispatches)||nonempty(run.registered_calls)||run.registered_catalog)return 'legacy_compaction_pending_authority';
  if(nonempty(data.record?.pinned?.tools)||nonempty(response.request.tools)||nonempty(response.bound_tools)||response.discovery)return 'legacy_compaction_tool_authority_pending';
  if(response.conversation||response.programmatic||response.image_lifecycle||nonempty(response.attachments)||nonempty(response.awaiting_calls)||nonempty(response.general_pending_calls)||nonempty(response.mcp_approvals)||nonempty(response.mcp_operation_keys))return 'legacy_compaction_hosted_authority_pending';
  if(!native&&nonempty(response.request.context_management))return 'legacy_compaction_explicit_projection_pending';
  if(run.terminal||run.terminal_error||run.ended_at_ms!=null||response.cancel_requested||response.deleted||response.error||response.stream_error||response.incomplete_reason)return 'legacy_compaction_terminal_projection_pending';
  if(!['queued','in_progress'].includes(response.status??'in_progress'))return 'legacy_compaction_terminal_projection_pending';
  if(!Array.isArray(data.messages)||data.messages[0]?.role!=='system'||typeof data.messages[0].content!=='string'||!Array.isArray(data.journal))return 'legacy_compaction_source_missing';
  if(nonempty(response.output?.items??response.output))return 'legacy_compaction_prior_output_pending';
  if(summary.finish_reason!=='stop'||(summary.native&&summary.native.status!=='completed')||nonempty(summary.message?.tool_calls)||typeof summary.message?.content!=='string'||!summary.message.content)return 'legacy_compaction_summary_invalid';
  const usage=summary.usage;
  if(!usage?.reported||![usage.prompt_tokens,usage.completion_tokens,usage.cached_tokens].every(value=>Number.isSafeInteger(value)&&value>=0))return 'legacy_compaction_usage_invalid';
  return undefined;
}

function addUsage(run:Value,usage:Value):Value {
  const previous=run.total??{},prior=(run.usage_samples??0)>0||(run.round??0)>0||previous.reported||['prompt_tokens','completion_tokens','total_tokens'].some(key=>(previous[key]??0)>0);
  const total={...previous};
  for(const key of ['prompt_tokens','completion_tokens','total_tokens','cached_tokens'])total[key]=(previous[key]??0)+(usage[key]??0);
  for(const key of ['reasoning_tokens','cache_write_tokens'])total[key]=prior?(previous[key]==null||usage[key]==null?null:previous[key]+usage[key]):usage[key]??null;
  total.reported=!!previous.reported||!!usage.reported;
  return total;
}
function responseUsage(total:Value,base?:Value):Usage {
  const subtract=(key:string):number=>Math.max(0,(total[key]??0)-(base?.[key]??0));
  return {input_tokens:subtract('prompt_tokens'),output_tokens:subtract('completion_tokens'),cached_tokens:subtract('cached_tokens'),reasoning_tokens:total.reasoning_tokens==null?null:subtract('reasoning_tokens'),cache_write_tokens:total.cache_write_tokens==null?null:subtract('cache_write_tokens')};
}

export async function adoptLegacyKnownCompaction(env:Env,storage:DurableObjectStorage,data:Value):Promise<LegacyCompactionAdoption|undefined> {
  if(legacyCompactionBlocker(data))return undefined;
  const original=data.run,owner=data.record.owner_id,session=data.record.id,event=`compact:${data.compact_count??0}`;
  const next=original.response.model_round_base==null?`round:${original.round??0}`:`response:${original.response.id}:round:${Math.max(0,(original.round??0)-original.response.model_round_base)}`;
  const sourceHash=await sha256hex(canonicalJson({run:original,messages:data.messages,journal:data.journal,compact_count:data.compact_count??0,history_instructions:data.history_instructions??[],...(data.native_context?{native_context:data.native_context}:{})}));
  const key=`legacy:known-compaction-adoption:${original.id}`;
  let adoption=await readChunkJson<LegacyCompactionAdoption>(storage,key);
  if(adoption&&adoption.source_hash!==sourceHash)throw new HttpError(409,'legacy_compaction_adoption_conflict');
  if(!adoption){
    const parent=await env.DB.prepare('SELECT request_hash,state,execution_finished_at,CAST(reserved_microusd AS TEXT) AS reserved_microusd FROM usage_reservations WHERE id=? AND account_id=? AND session_id=?').bind(original.id,owner,session).first<Value>();
    const hold=await env.DB.prepare('SELECT id,request_hash,state FROM usage_reservations WHERE account_id=? AND session_id=? AND idempotency_key=?').bind(owner,session,`completion:${original.id}:${event}`).first<Value>();
    if(!parent||!hold||parent.state!=='reserved'||parent.execution_finished_at!=null||!['reserved','settled'].includes(hold.state))return undefined;
    if(await env.DB.prepare('SELECT id FROM usage_reservations WHERE account_id=? AND idempotency_key=?').bind(owner,`completion:${original.id}:${next}`).first())return undefined;
    const route=await env.DB.prepare('SELECT request_hash FROM response_routes WHERE id=? AND account_id=? AND session_id=?').bind(original.response.id,owner,session).first<Value>();
    if(!route)return undefined;
    const receipt=parseJson<Value>(hold.request_hash);
    if(!receipt.model||!Number.isSafeInteger(receipt.input_upper_bound))return undefined;
    const resource:ResourceReservation={id:original.id,owner,sessionId:session,runId:original.id,reservedMicrousd:parent.reserved_microusd,resourcePricingJson:env.RESOURCE_PRICING_JSON};
    const reservation:RunReservation={...resource,completionId:hold.id,completionEvent:event,model:receipt.model,inputTokensUpperBound:receipt.input_upper_bound,price:receipt.price};
    const tail=cloneJson(original.compaction_tail?.messages??data.messages.slice(1).filter((message:Value)=>message.role==='user').slice(-1));
    if(!Array.isArray(tail)||tail.some((message:Value)=>message.role!=='user'||nonempty(message.tool_calls)))return undefined;
    const summary=`Earlier session context (summary):\n${original.pending_compaction.message.content}`;
    const messages=[cloneJson(data.messages[0]),{role:'user',content:summary},...tail];
    let native: LegacyNativeCompactionProjection | undefined;
    if (data.native_context) {
      if (canonicalJson(receipt.model) !== canonicalJson(data.record.pinned.model)) return;
      native = await projectLegacyNativeCompaction(env, storage, data, summary);
      if (!native) return;
    }
    const run=cloneJson(original);run.total=addUsage(run,run.pending_compaction.usage);run.usage_samples=(run.usage_samples??0)+1;run.pending_compaction=null;run.compaction_tail=null;run.compaction_source_end=data.journal.length;
    const old=run.response,events=cloneJson(old.events??[]);
    let sequence=events.reduce((high:number,entry:Value)=>Math.max(high,(entry.sequence_number??-1)+1),Math.max(old.next_sequence??0,old.reserved_sequence_end??0));
    const { compactionItem, activeBoundary, ...nativeFields } = native ?? {} as Partial<LegacyNativeCompactionProjection>;
    const output = compactionItem ? [compactionItem] : [];
    if (compactionItem) for (const type of ['response.output_item.added', 'response.output_item.done']) {
      events.push({ type, item: compactionItem, output_index: 0, sequence_number: sequence++ });
    }
    const response={...cloneJson(old),request:cloneJson(old.request),execution_request:{...cloneJson(old.request),...(old.effective_instructions!=null?{instructions:old.effective_instructions}:{})},request_hash:route.request_hash,run_request_hash:parent.request_hash,run_id:run.id,run_resource:resource,round:run.round??0,legacy_model_round_base:old.model_round_base??null,legacy_compaction_adoption:run.id,messages:messages.slice(1),source_messages:[],input_items:cloneJson(old.input_items??[]),attachments:[],output,events,next_event_sequence:sequence,status:'in_progress',completed_at:null,error:null,provider_pending:false,completion_receipt:null,completion_applied:false,completion_usage_applied:false,execution_phase:'model',active_source_begin:activeBoundary??1,native_append_boundary:0,auto_compacted:true,compaction_source_end:0,usage:responseUsage(run.total,old.usage_base),pinned_snapshot:cloneJson(data.record.pinned),configuration_snapshot:cloneJson(data.record.configuration??null),traceparent:run.traceparent,...(native ? nativeFields : {legacy_compaction_prefix:data.messages[0].content})};
    adoption={version:1,source_hash:sourceHash,original_run:cloneJson(original),run,response,messages,input_tokens:0,measured_messages:0,compact_count:(data.compact_count??0)+1,compaction_source_end:data.journal.length,next_completion_event:next,run_resource:resource,model_settled:false,reservation};
    await writeChunkJson(storage,key,adoption);
  }
  if(!adoption.model_settled){
    const usage=original.pending_compaction.usage;
    await settleRun(env,adoption.reservation,{input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,cached_tokens:usage.cached_tokens,reasoning_tokens:usage.reasoning_tokens??undefined,cache_write_tokens:usage.cache_write_tokens??undefined,reported:true,cost:typeof usage.cost==='number'?numberSource(usage,'cost')??String(usage.cost):usage.cost},usage.provider_request_id);
    adoption.model_settled=true;
    await writeChunkJson(storage,key,adoption);
  }
  return adoption;
}
