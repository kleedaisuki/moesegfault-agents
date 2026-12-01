import { HttpError, encoder, sha256hex } from '../util.js';
import { cloneJson } from '../json.js';
import { readChunkJson, writeChunkJson } from '../persistence.js';
import { validateProgrammaticValue, type ProgramClientCall, type ProgramGrant } from './programmatic.js';

type Value = any;
export interface ProgramPause {
  owner: string;
  session: string;
  program_call_id: string;
  run: string;
  response: string;
  expires_at_ms: number;
  calls: { call_id: string; grant: ProgramGrant; item: Value; approval_request_id?: string }[];
  accepted?: ProgramAcceptance;
  cancelled?: boolean;
}
interface ProgramAcceptance {
  response: string;
  request_hash: string;
  outputs_hash: string;
  outputs: { call_id: string; item: Value; result: Value }[];
  active: boolean;
}
export interface ProgramContinuation {
  pause: ProgramPause;
  acceptance: ProgramAcceptance;
  remaining: ProgramPause['calls'];
}
export interface ProgramDelivery {
  result: Value;
  item: Value;
  response_id: string;
  request_hash: string;
}
interface Scope { programCallId: string; runId: string; responseId: string; expiresAt: number }
function fail(code: string, status = 400): never { throw new HttpError(status, code); }
function canonical(value: Value): string {
  if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const key=(responseId:string)=>`typescript.programmatic.pause:${responseId}`;

export class ProgramMailbox {
  constructor(private readonly storage: DurableObjectStorage, private readonly owner: string, private readonly session: string) {}
  async read(responseId: string): Promise<ProgramPause|undefined> {
    const pause=await readChunkJson<ProgramPause>(this.storage,key(responseId));
    if(pause&&(pause.owner!==this.owner||pause.session!==this.session))return fail('program_scope_mismatch',404);
    return pause;
  }
  async pauseBatch(scope: Scope, calls: ProgramClientCall[]): Promise<ProgramPause> {
    if(!scope.programCallId||!scope.responseId||!scope.runId||scope.expiresAt<=Date.now()||!calls.length||calls.length>64)return fail('invalid_program_pause');
    const prepared=calls.map(call=>{
      const item=call.publicCall;
      if(item.type==='mcp_approval_request'){
        if(call.grant.target!=='mcp'||typeof item.id!=='string'||typeof call.call.call_id!=='string')return fail('invalid_program_pause');
        return {call_id:call.call.call_id,grant:call.grant,item,approval_request_id:item.id};
      }
      if(call.grant.target!=='client'||typeof item.call_id!=='string'||item.caller?.type!=='program'||item.caller.caller_id!==scope.programCallId)return fail('invalid_program_pause');
      return {call_id:item.call_id,grant:call.grant,item};
    });
    if(new Set(prepared.map(call=>call.call_id)).size!==prepared.length)return fail('invalid_program_pause');
    const pause:ProgramPause={owner:this.owner,session:this.session,program_call_id:scope.programCallId,run:scope.runId,response:scope.responseId,expires_at_ms:scope.expiresAt,calls:prepared};
    const existing=await this.read(scope.responseId);
    if(existing){const {accepted,cancelled,...identity}=existing;if(canonical(identity)!==canonical(pause))return fail('program_pause_conflict',409);return existing;}
    await writeChunkJson(this.storage,key(scope.responseId),pause);
    return pause;
  }
  async prepare(previousResponseId: string, successorResponseId: string, requestHash: string, input: Value[]): Promise<ProgramContinuation|undefined> {
    const pause=await this.read(previousResponseId);
    if(!pause)return undefined;
    if(pause.cancelled||pause.expires_at_ms<=Date.now())return fail('program_not_active',409);
    const supplied=input.filter(item=>['function_call_output','custom_tool_call_output','mcp_approval_response'].includes(item.type));
    if(!supplied.length||supplied.length>64)return fail('invalid_programmatic_output');
    const outputs:ProgramAcceptance['outputs']=[],seen=new Set<string>();
    for(const item of supplied){
      const pending=pause.calls.find(call=>item.type==='mcp_approval_response'?call.approval_request_id===item.approval_request_id:call.call_id===item.call_id);
      if(!pending||seen.has(pending.call_id))return fail('program_call_not_found');
      seen.add(pending.call_id);
      if(item.type==='mcp_approval_response'){
        if(!pending.approval_request_id||typeof item.approve!=='boolean'||item.reason!==undefined&&item.reason!==null&&(typeof item.reason!=='string'||encoder.encode(item.reason).length>4096||item.reason.includes('\0'))||Object.keys(item).some(key=>!['type','id','approval_request_id','approve','reason'].includes(key)))return fail('invalid_mcp_approval_response');
        outputs.push({call_id:pending.call_id,item:cloneJson(item),result:{approval_request_id:item.approval_request_id,approve:item.approve,...(item.reason!=null?{reason:item.reason}:{})}});
        continue;
      }
      const expected=pending.grant.kind==='custom'?'custom_tool_call_output':'function_call_output';
      if(item.type!==expected||item.caller?.type!=='program'||item.caller.caller_id!==pause.program_call_id||item.status!==undefined&&item.status!=='completed')return fail('program_output_caller_mismatch');
      if(typeof item.output!=='string'&&!Array.isArray(item.output))return fail('invalid_programmatic_output');
      if(encoder.encode(JSON.stringify(item.output)).length>1024*1024)return fail('programmatic_value_limit');
      let result=item.output;
      if(typeof result==='string'){try{result=JSON.parse(result);}catch{}}
      await validateProgrammaticValue(pending.grant,result,true);
      outputs.push({call_id:item.call_id,item:cloneJson(item),result});
    }
    const acceptance:ProgramAcceptance={response:successorResponseId,request_hash:requestHash,outputs_hash:await sha256hex(canonical(outputs)),outputs,active:false};
    if(pause.accepted&&(pause.accepted.response!==successorResponseId||pause.accepted.request_hash!==requestHash||pause.accepted.outputs_hash!==acceptance.outputs_hash))return fail('program_result_conflict',409);
    return {pause,acceptance:pause.accepted??acceptance,remaining:pause.calls.filter(call=>!seen.has(call.call_id))};
  }
  async commit(plan: ProgramContinuation): Promise<void> {
    await this.storage.transaction(async transaction=>{
      const current=await readChunkJson<ProgramPause>(transaction,key(plan.pause.response));
      if(!current||current.owner!==this.owner||current.session!==this.session||current.cancelled||current.program_call_id!==plan.pause.program_call_id||current.run!==plan.pause.run||current.expires_at_ms<=Date.now())return fail('program_not_active',409);
      if(current.accepted){
        if(current.accepted.response!==plan.acceptance.response||current.accepted.request_hash!==plan.acceptance.request_hash||current.accepted.outputs_hash!==plan.acceptance.outputs_hash)return fail('program_result_conflict',409);
        return;
      }
      current.accepted=plan.acceptance;
      await writeChunkJson(transaction,key(current.response),current);
      if(plan.remaining.length){
        const successor:ProgramPause={owner:current.owner,session:current.session,program_call_id:current.program_call_id,run:current.run,response:plan.acceptance.response,expires_at_ms:current.expires_at_ms,calls:plan.remaining};
        await writeChunkJson(transaction,key(successor.response),successor);
      }
      await transaction.put(`typescript.programmatic.successor:${plan.acceptance.response}`,current.response);
    });
  }
  async activate(successorResponseId: string): Promise<void> {
    await this.storage.transaction(async transaction=>{
      const previous=await transaction.get<string>(`typescript.programmatic.successor:${successorResponseId}`);
      if(!previous)return fail('program_pause_missing',409);
      const pause=await readChunkJson<ProgramPause>(transaction,key(previous));
      if(!pause||pause.owner!==this.owner||pause.session!==this.session||pause.accepted?.response!==successorResponseId||pause.cancelled)return fail('program_not_active',409);
      if(pause.accepted.active)return;
      pause.accepted.active=true;await writeChunkJson(transaction,key(previous),pause);
    });
  }
  async wait(previousResponseId: string, callId: string, signal?: AbortSignal): Promise<ProgramDelivery> {
    let responseId=previousResponseId;
    for(;;){
      if(signal?.aborted)return fail('program_cancelled',409);
      const pause=await this.read(responseId);
      if(!pause||pause.cancelled||pause.expires_at_ms<=Date.now())return fail('program_not_active',409);
      if(!pause.calls.some(call=>call.call_id===callId))return fail('program_call_not_found');
      if(pause.accepted?.active){
        const output=pause.accepted.outputs.find(output=>output.call_id===callId);
        if(!output){responseId=pause.accepted.response;continue;}
        return {result:output.result,item:output.item,response_id:pause.accepted.response,request_hash:pause.accepted.request_hash};
      }
      await new Promise<void>(resolve=>setTimeout(resolve,200));
    }
  }
  async cancel(responseId: string): Promise<void> {
    await this.storage.transaction(async transaction=>{
      const pause=await readChunkJson<ProgramPause>(transaction,key(responseId));if(!pause)return;
      if(pause.owner!==this.owner||pause.session!==this.session)return fail('program_scope_mismatch',404);
      pause.cancelled=true;await writeChunkJson(transaction,key(responseId),pause);
    });
  }
}
