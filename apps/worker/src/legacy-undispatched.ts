import type { Env } from './types.js';
import type { Value,Usage } from './provider.js';
import type { ResourceReservation } from './billing.js';
import { canonicalJson,cloneJson,stringifyJson } from './json.js';
import { readChunkJson,writeChunkJson } from './persistence.js';
import { HttpError,sha256hex } from './util.js';
import { projectLegacyNativeUndispatched } from './legacy-native-undispatched.js';

export interface LegacyUndispatchedAdoption {
  version:1;
  source_hash:string;
  original_run:Value;
  response:Value;
  messages:Value[];
  journal_append:Value[];
  input_tokens:number;
  measured_messages:number;
  next_completion_event:string;
  run_resource?:ResourceReservation;
}
function nonempty(value:Value):boolean {
  if(value==null||value===false)return false;
  return typeof value!=='object'||Object.values(value).some(nonempty);
}
export function legacyUndispatchedBlocker(data:Value):string|undefined {
  const run=data.run,response=run?.response;
  if(!run?.id||!response?.id||!response.request)return 'legacy_queued_response_missing';
  if(run.pending_completion||run.pending_compaction||run.provider_in_flight||run.compaction_in_flight)return 'legacy_queued_provider_effect_evidenced';
  if(run.terminal||run.terminal_error||run.ended_at_ms!=null||response.cancel_requested||response.deleted||response.error||response.stream_error||response.incomplete_reason||!['queued','in_progress'].includes(response.status))return 'legacy_queued_lifecycle_mismatch';
  if(data.record?.pinned?.model?.protocol!=='responses'&&(data.native_context||run.native_input||nonempty(data.history_instructions)))return 'legacy_queued_native_projection_pending';
  if(data.record?.pinned?.workspace||nonempty(data.pending)||nonempty(run.tool_dispatches)||nonempty(run.registered_calls)||run.registered_catalog)return 'legacy_queued_pending_authority';
  if(nonempty(data.record?.pinned?.tools)||nonempty(data.record?.configuration?.tools)||nonempty(response.request.tools)||nonempty(response.bound_tools)||response.discovery)return 'legacy_queued_tool_authority_pending';
  if(response.conversation||response.programmatic||response.image_lifecycle||nonempty(response.attachments)||nonempty(response.awaiting_calls)||nonempty(response.general_pending_calls)||nonempty(response.mcp_approvals)||nonempty(response.mcp_operation_keys))return 'legacy_queued_hosted_authority_pending';
  if(response.execution?.warmup||nonempty(response.request.context_management))return 'legacy_queued_execution_policy_pending';
  if(nonempty(response.output?.items??response.output)||(run.usage_samples??0)>0||run.total?.reported||response.usage?.reported||['prompt_tokens','completion_tokens','total_tokens','cached_tokens','reasoning_tokens','cache_write_tokens'].some(key=>(run.total?.[key]??0)>0))return 'legacy_queued_prior_model_output';
  if(!Array.isArray(data.messages)||data.messages[0]?.role!=='system'||!Array.isArray(data.journal)||!Number.isSafeInteger(run.round??0)||(run.round??0)<0)return 'legacy_queued_source_missing';
  return undefined;
}
function originalRunHash(owner:string,session:string,model:Value):string {
  const serialized={provider:model.provider,model:model.model,context_window:model.context_window,max_output_tokens:model.max_output_tokens,...(model.credential_id!=null?{credential_id:model.credential_id}:{}),...(model.protocol!=null?{protocol:model.protocol}:{})};
  return `${owner}:${session}:${stringifyJson(serialized)}`;
}
function oldUsage(value:Value):Usage|null {
  if(!value)return null;
  return {input_tokens:value.prompt_tokens??0,output_tokens:value.completion_tokens??0,cached_tokens:value.cached_tokens??0,reasoning_tokens:value.reasoning_tokens??null,cache_write_tokens:value.cache_write_tokens??null};
}
export async function adoptLegacyUndispatched(env:Env,storage:DurableObjectStorage,data:Value):Promise<LegacyUndispatchedAdoption|undefined> {
  if(legacyUndispatchedBlocker(data))return undefined;
  const run=data.run,old=run.response,owner=data.record.owner_id,session=data.record.id;
  const sourceHash=await sha256hex(canonicalJson({run,messages:data.messages,journal:data.journal,record:data.record,...(data.record.pinned.model.protocol==='responses'?{native_context:data.native_context??null,history_instructions:data.history_instructions??[],pending_configurations:data.pending_configurations??[]}: {})})),key=`legacy:undispatched-adoption:${run.id}`;
  // A missing in-memory dispatch fence cannot override an existing paid-operation record.
  if(await env.DB.prepare('SELECT id FROM usage_reservations WHERE account_id=? AND instr(idempotency_key,?)=1 LIMIT 1').bind(owner,`completion:${run.id}:`).first())return undefined;
  const stored=await readChunkJson<LegacyUndispatchedAdoption>(storage,key);
  if(stored){if(stored.source_hash!==sourceHash)throw new HttpError(409,'legacy_queued_adoption_conflict');return stored;}
  const parent=await env.DB.prepare('SELECT state,execution_finished_at,request_hash,CAST(reserved_microusd AS TEXT) AS reserved_microusd FROM usage_reservations WHERE id=? AND account_id=? AND session_id=?').bind(run.id,owner,session).first<Value>();
  if(run.admitted&&!parent)return undefined;
  if(parent&&(parent.state!=='reserved'||parent.execution_finished_at!=null))return undefined;
  const route=await env.DB.prepare('SELECT request_hash FROM response_routes WHERE id=? AND account_id=? AND session_id=?').bind(old.id,owner,session).first<Value>();
  if(!route)return undefined;
  const resource:ResourceReservation|undefined=parent?{id:run.id,owner,sessionId:session,runId:run.id,reservedMicrousd:parent.reserved_microusd,resourcePricingJson:env.RESOURCE_PRICING_JSON}:undefined;
  const events=cloneJson(old.events??[]),sequence=Math.max(old.next_sequence??0,old.reserved_sequence_end??0,...events.map((entry:Value)=>(entry.sequence_number??-1)+1));
  const native=data.record.pinned.model.protocol==='responses'?await projectLegacyNativeUndispatched(env,storage,data):undefined;
  if(data.record.pinned.model.protocol==='responses'&&!native)return undefined;
  const messages=cloneJson(data.messages),next=old.model_round_base==null?`round:${run.round??0}`:`response:${old.id}:round:${Math.max(0,(run.round??0)-old.model_round_base)}`;
  const response={...cloneJson(old),request:cloneJson(old.request),execution_request:{...cloneJson(old.request),...(old.effective_instructions!=null?{instructions:old.effective_instructions}:{})},request_hash:route.request_hash,run_request_hash:parent?.request_hash??originalRunHash(owner,session,data.record.pinned.model),run_id:run.id,...(resource?{run_resource:resource}:{}),round:run.round??0,legacy_model_round_base:old.model_round_base??null,legacy_undispatched_adoption:run.id,messages:messages.slice(1),source_messages:[],input_items:cloneJson(old.input_items??[]),attachments:[],output:[],events,next_event_sequence:sequence,status:'queued',completed_at:null,error:null,provider_pending:false,completion_receipt:null,completion_applied:false,completion_usage_applied:false,execution_phase:'model',active_source_begin:Math.max(0,messages.length-2),native_append_boundary:0,usage:oldUsage(old.usage),pinned_snapshot:cloneJson(data.record.pinned),configuration_snapshot:cloneJson(data.record.configuration??null),traceparent:run.traceparent,...(native??{})};
  const adoption:LegacyUndispatchedAdoption={version:1,source_hash:sourceHash,original_run:cloneJson(run),response,messages,journal_append:[],input_tokens:data.input_tokens??0,measured_messages:data.measured_messages??0,next_completion_event:next,...(resource?{run_resource:resource}:{})};
  await writeChunkJson(storage,key,adoption);
  return adoption;
}
