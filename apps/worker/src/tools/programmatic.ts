import type { ToolCall, ToolContext, ToolResult } from '../tools.js';
import { operationIdentity } from './identity.js';
import type { McpSnapshot } from './mcp.js';
import { HttpError, encoder, decoder, randomToken, sha256hex } from '../util.js';
import { cloneJson, parseJson, stringifyJson, canonicalJson } from '../json.js';
import { readChunkJson, writeChunkJson } from '../persistence.js';
import { reserveAccountResources, requireResource, recordResource, finishRun, type ResourceReservation } from '../billing.js';
import { validateToolSchema, validateToolInstance, validateClientRequest, projectClientOutput } from '../client-tools.js';
import { programmaticTemplate } from './programmatic-template.js';

type Value = any;
export const PROGRAM_ALIAS = '__agents_program';
const MAX_VALUE = 1024 * 1024, MAX_CALLS = 256, MAX_POLICY = 256 * 1024;
export interface ProgramGrant { path: string[]; kind: 'function'|'custom'; target: 'time'|'mcp'|'client'; declaration: Value; alias?: string }
export interface ProgramClientCall { grant: ProgramGrant; call: ToolCall; arguments: Value; publicCall: Value }
export interface ProgramContext extends ToolContext { responseId: string; maxCalls?: number; beforeCall?: (callId: string, grant: ProgramGrant) => Promise<void>; onItems?: (items: Value[]) => Promise<void>; onClientCalls?: (calls: ProgramClientCall[], scope: { programCallId: string; expiresAt: number }) => Promise<void> }
export interface ProgramRuntimeScope { programCallId: string; expiresAt: number }
export type NestedDispatcher = (grant: ProgramGrant, call: ToolCall, arguments_: Value, publicCall: Value, scope: ProgramRuntimeScope) => Promise<Value>;
interface NestedCall { sequence: number; target: string[]; arguments: Value; call_id: string; item_id: string; phase: 'prepared'|'dispatched'|'known'; result?: Value; resolution_order?: number }
interface ProgramState {
  owner: string; session: string; response: string; operation_identity: string; source_call: string; argument_hash: string; code: string;
  item_id: string; call_id: string; fingerprint: string; worker_id: string; module?: string; module_sha256: string;
  grants: ProgramGrant[]; calls: NestedCall[]; items: Value[]; phase: 'ready'|'dispatched'|'known'|'complete'|'incomplete';
  admitted_at_ms: number; expires_at_ms: number; result?: string; error?: string; native_receipt?: {started_at_ms:number;response_at_ms:number};
  max_calls?: number; valid_frame?: boolean; funding?: ResourceReservation; terminal?: 'complete'|'incomplete';
}
function fail(code: string, status = 400): never { throw new HttpError(status, code); }
const canonical = canonicalJson;
function bytes(value: Value, max = MAX_VALUE, code = 'programmatic_value_limit'): string {
  let wire: string; try { wire = stringifyJson(value); } catch { return fail(code); }
  if (wire === undefined || encoder.encode(wire).length > max) return fail(code);
  return wire;
}
function validPath(path: string[]): boolean { return path.length > 0 && path.length <= 9 && path.every(part => /^[A-Za-z0-9_-]{1,256}$/.test(part) && !part.startsWith('__agents_')); }
function allowed(declaration: Value): boolean {
  if (declaration.allowed_callers == null) return false;
  const callers = declaration.allowed_callers;
  if (!Array.isArray(callers) || callers.length > 2 || callers.some((v: unknown) => !['direct','programmatic'].includes(String(v))) || new Set(callers).size !== callers.length) return fail('invalid_programmatic_callers');
  return callers.includes('programmatic');
}
type ProgramAdmissionContext=Pick<ToolContext,'env'|'owner'|'agent'>;
function grantsFor(ctx: ProgramAdmissionContext, declarations: Value[], mcp?: McpSnapshot): ProgramGrant[] {
  const grants: ProgramGrant[] = [];
  function insert(grant: ProgramGrant): void {
    if (!validPath(grant.path) || grants.some(old => canonical(old.path) === canonical(grant.path))) return fail('programmatic_tool_conflict');
    if(grant.kind==='function')validateToolSchema(grant.declaration.parameters);
    else validateClientRequest({tools:[grant.declaration]});
    if(grant.declaration.output_schema!==undefined&&grant.declaration.output_schema!==null)validateToolSchema(grant.declaration.output_schema);
    grants.push(grant); if (grants.length > 128) return fail('programmatic_tool_limit');
  }
  let budget = 128;
  function collect(tools: Value[], namespace: string[], depth: number): void {
    if (!Array.isArray(tools) || depth > 8) return fail('programmatic_tool_limit');
    for (const declaration of tools) {
      if (--budget < 0) return fail('programmatic_tool_limit');
      if (declaration.type === 'namespace') { collect(declaration.tools, [...namespace, declaration.name], depth + 1); continue; }
      if (!['function','custom'].includes(declaration.type) || declaration.defer_loading === true || !allowed(declaration)) continue;
      const path = [...namespace, declaration.name];
      if (!validPath(path)) return fail('invalid_programmatic_tool_path');
      if (declaration.type === 'function' && (!declaration.parameters || typeof declaration.parameters !== 'object' || Array.isArray(declaration.parameters))) return fail('invalid_programmatic_argument_schema');
      insert({ path, kind: declaration.type, target: 'client', declaration: cloneJson(declaration) });
    }
  }
  collect(declarations, [], 0);
  if ((ctx.agent.tools ?? []).some((tool: Value) => (typeof tool === 'string' ? tool : tool.name) === 'time')) insert({ path: ['time'], kind: 'function', target: 'time', declaration: { type: 'function', name: 'time', strict: true, parameters: { type: 'object', properties: {}, additionalProperties: false }, allowed_callers: ['programmatic'] } });
  for (const server of mcp?.servers ?? []) if (server.programmatic && !server.deferred && server.owner === ctx.owner) for (const tool of server.tools) insert({ path: [server.label, tool.name], kind: 'function', target: 'mcp', alias: tool.alias, declaration: { type:'function', name:tool.name, description:tool.description, parameters:tool.input_schema, strict:true, allowed_callers:['programmatic'] } });
  grants.sort((a,b) => canonical(a.path).localeCompare(canonical(b.path)));
  bytes(grants, MAX_POLICY, 'programmatic_policy_limit');
  return grants;
}
export function programmaticGrants(ctx: ProgramAdmissionContext,declarations: Value[],mcp?: McpSnapshot):ProgramGrant[]{return grantsFor(ctx,declarations,mcp);}
export function programmaticRequested(declarations: Value[]): boolean {
  const count = declarations.filter(tool => tool.type === 'programmatic_tool_calling').length;
  if (count > 1) return fail('duplicate_programmatic_tool');
  return count === 1;
}
export function validateProgrammaticConfiguration(ctx: ProgramAdmissionContext): void {
  const loader = ctx.env.PROGRAM_LOADER as WorkerLoader | undefined;
  if (!loader?.get) return fail('programmatic_unavailable', 422);
  let pricing: Value; try { pricing = parseJson(ctx.env.RESOURCE_PRICING_JSON); } catch { return fail('programmatic_unavailable', 422); }
  for (const [unit,numerator,denominator] of [['dynamic_worker_creation_day',2000,1],['dynamic_worker_request',3,10],['dynamic_worker_cpu_slot_100ms',2,1]] as const) {
    const matches = pricing.tariffs?.filter((t: Value) => t.unit === unit) ?? [];
    if (matches.length !== 1 || matches[0].resource !== 'worker' || matches[0].price_version !== pricing.version || String(matches[0].microusd_numerator) !== String(numerator) || String(matches[0].quantity_denominator) !== String(denominator)) return fail('programmatic_unavailable', 422);
  }
}
export function programmaticDefinitions(ctx: ProgramAdmissionContext, declarations: Value[], mcp?: McpSnapshot): Value[] {
  if (!programmaticRequested(declarations)) return declarations;
  validateProgrammaticConfiguration(ctx);
  const grants = grantsFor(ctx,declarations,mcp);
  const interfaces = grants.map(grant => ({ path:grant.path,type:grant.kind,...Object.fromEntries(['description','parameters','format','output_schema'].filter(key => grant.declaration[key] !== undefined).map(key => [key,grant.declaration[key]])) }));
  const definition = { type:'function', name:PROGRAM_ALIAS, strict:true, description:`Run one JavaScript program with top-level await. Use tools.<name>(arguments) only from the admitted interface below. Emit a final result with text(value). There is no Node, filesystem, subprocess, console or direct network. Available interfaces: ${stringifyJson(interfaces)}`, parameters:{type:'object',properties:{code:{type:'string',minLength:1,maxLength:65536}},required:['code'],additionalProperties:false} };
  return declarations.flatMap(tool => {
    if (tool.type === 'programmatic_tool_calling') return [definition];
    if (['function','custom'].includes(tool.type) && tool.allowed_callers && !tool.allowed_callers.includes('direct')) return [];
    if (tool.type === 'namespace') return [{...tool,tools:programmaticDefinitionsNested(tool.tools)}];
    return [tool];
  });
}
function programmaticDefinitionsNested(tools: Value[]): Value[] { return tools.flatMap(tool => tool.type === 'namespace' ? [{...tool,tools:programmaticDefinitionsNested(tool.tools)}] : tool.allowed_callers && !tool.allowed_callers.includes('direct') ? [] : [tool]); }
export function isProgrammaticTool(name: string): boolean { return name === PROGRAM_ALIAS; }
export function rewriteProgrammaticChoice(choice: Value): Value {
  if (choice?.type === 'programmatic_tool_calling') return {type:'function',name:PROGRAM_ALIAS};
  if (choice?.type === 'allowed_tools') return {...choice,tools:choice.tools.map(rewriteProgrammaticChoice)};
  return choice;
}

export async function validateProgrammaticValue(grant: ProgramGrant, value: Value, result = false): Promise<void> {
  bytes(value);
  if (!result && (grant.kind === 'custom' ? typeof value !== 'string' : !value || typeof value !== 'object' || Array.isArray(value))) return fail('invalid_programmatic_function_arguments');
  if(!result&&grant.kind==='custom'){
    try{projectClientOutput({type:'custom_tool_call',id:'program-validation',call_id:'program-validation',name:grant.declaration.name,input:value,status:'completed'},[grant.declaration]);}
    catch{return fail('programmatic_custom_format_violation');}
  }
  const schema = result ? grant.declaration.output_schema : grant.declaration.parameters;
  if (schema === undefined || schema === null || !result && grant.declaration.strict !== true && grant.target !== 'time') return;
  const valid = validateToolInstance(schema,value);
  if (!valid) return fail(result ? 'programmatic_result_schema_violation' : 'programmatic_argument_schema_violation');
}
interface Frame { status: 'paused'|'completed'|'failed'; program_id?: string; calls: {sequence:number;target:string[];arguments:Value}[]; result?: string; error?: string; media?: Value[]; entropy?: Value[] }
class FrameReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = new Uint8Array();
  private count = 0;
  constructor(body: ReadableStream<Uint8Array>) { this.reader = body.getReader(); }
  async next(deadline: number, signal: AbortSignal): Promise<Frame> {
    for (;;) {
      const newline = this.buffer.indexOf(10);
      if (newline >= 0) {
        if (newline > MAX_VALUE || ++this.count > 514) return fail('program_frame_limit');
        const line = this.buffer.slice(0,newline); this.buffer = this.buffer.slice(newline+1);
        let frame: Value; try { frame = parseJson(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(line)); } catch { return fail('invalid_program_runtime_reply'); }
        return frame;
      }
      if (this.buffer.length > MAX_VALUE) return fail('program_frame_limit');
      const { value,done } = await bounded(this.reader.read(),deadline,signal);
      if (done) return fail('program_channel_closed');
      const joined = new Uint8Array(this.buffer.length+value.length); joined.set(this.buffer); joined.set(value,this.buffer.length); this.buffer=joined;
    }
  }
  async close(): Promise<void> { try { await this.reader.cancel(); } catch {} }
}
async function bounded<T>(promise: Promise<T>, deadline: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return fail('program_cancelled');
  if (Date.now() >= deadline) return fail('program_expired');
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  try {
    return await Promise.race([promise,new Promise<never>((_,reject) => {
      onAbort=()=>reject(new HttpError(409,'program_cancelled'));
      signal.addEventListener('abort',onAbort,{once:true});
      timer=setTimeout(()=>reject(new HttpError(409,'program_expired')),deadline-Date.now());
    })]);
  } finally { if(timer!==undefined)clearTimeout(timer); if(onAbort)signal.removeEventListener('abort',onAbort); }
}
function checkFrame(frame: Frame, program: ProgramState): void {
  if (!frame || !['paused','completed','failed'].includes(frame.status) || frame.program_id && frame.program_id !== program.call_id || !Array.isArray(frame.calls) || frame.calls.length > 64 || frame.entropy?.length || frame.media?.length) return fail('invalid_program_runtime_reply');
  if (frame.status === 'paused' && (!frame.calls.length || frame.result !== undefined || frame.error !== undefined)) return fail('invalid_program_runtime_reply');
  if (frame.status === 'completed' && (frame.calls.length || typeof frame.result !== 'string' || frame.error !== undefined)) return fail('invalid_program_runtime_reply');
  if (frame.status === 'failed' && (frame.calls.length || typeof frame.error !== 'string' || frame.result !== undefined)) return fail('invalid_program_runtime_reply');
  if (frame.result !== undefined) bytes(frame.result);
}
function programItem(program: ProgramState): Value { return {type:'program',id:program.item_id,call_id:program.call_id,code:program.code,fingerprint:program.fingerprint}; }
function outputItem(program: ProgramState): Value { return {type:'program_output',id:`progout_${program.item_id.slice(5)}`,call_id:program.call_id,result:program.result ?? stringifyJson({error:{code:program.error ?? 'program_runtime_lost'}}),status:program.phase==='complete'?'completed':'incomplete'}; }
function callItem(program: ProgramState, call: NestedCall, grant: ProgramGrant): Value {
  return {type:grant.kind==='custom'?'custom_tool_call':'function_call',id:call.item_id,call_id:call.call_id,name:grant.path.at(-1),...(grant.kind==='custom'?{input:call.arguments}:{arguments:stringifyJson(call.arguments)}),status:'completed',caller:{type:'program',caller_id:program.call_id},...(grant.path.length>1?{namespace:grant.path.slice(0,-1).join('.')}:{})};
}
function resultItem(program: ProgramState, call: NestedCall, grant: ProgramGrant): Value {
  return {type:grant.kind==='custom'?'custom_tool_call_output':'function_call_output',id:`presult_${call.call_id.slice(5)}`,call_id:call.call_id,output:typeof call.result==='string'&&grant.kind==='custom'?call.result:stringifyJson(call.result),status:'completed',caller:{type:'program',caller_id:program.call_id},...(grant.path.length>1?{namespace:grant.path.slice(0,-1).join('.')}:{})};
}
async function publish(ctx: ProgramContext, program: ProgramState, key: string, items: Value[]): Promise<void> {
  const fresh=items.filter(item=>!program.items.some(old=>old.id===item.id));
  program.items.push(...fresh); await writeChunkJson(ctx.state.storage,key,program);
  if(fresh.length&&ctx.onItems)await ctx.onItems(fresh);
}
async function createState(ctx: ProgramContext, call: ToolCall, declarations: Value[], mcp?: McpSnapshot): Promise<ProgramState> {
  let arguments_: Value; try { arguments_=parseJson(call.arguments); } catch { return fail('invalid_programmatic_arguments'); }
  if(!arguments_||typeof arguments_!=='object'||Object.keys(arguments_).length!==1||typeof arguments_.code!=='string'||!arguments_.code||encoder.encode(arguments_.code).length>65536||arguments_.code.includes('\0'))return fail('invalid_programmatic_arguments');
  validateProgrammaticConfiguration(ctx);
  const operation=ctx.round===undefined?(call.call_id??call.id??''):operationIdentity(ctx,call,'call'),execution=await sha256hex(operation),identity=await sha256hex(stringifyJson([ctx.owner,ctx.sessionId,ctx.responseId,execution]));
  const module=programmaticTemplate.replace('/*__MAGENTS_PROGRAM_BODY__*/',stringifyJson(`'use strict';\n${arguments_.code}`));
  if(encoder.encode(module).length>256*1024)return fail('program_source_limit');
  const moduleHash=await sha256hex(module),workerId=`program-${identity.slice(0,48)}-${moduleHash.slice(0,16)}`;
  return {owner:ctx.owner,session:ctx.sessionId,response:ctx.responseId,operation_identity:operation,source_call:call.call_id??call.id??'',argument_hash:await sha256hex(call.arguments),code:arguments_.code,item_id:`prog_${identity}`,call_id:`call_prog_${identity}`,fingerprint:randomToken(),worker_id:workerId,module,module_sha256:moduleHash,grants:grantsFor(ctx,declarations,mcp),max_calls:Math.min(ctx.maxCalls??MAX_CALLS,MAX_CALLS),calls:[],items:[],phase:'ready',admitted_at_ms:Date.now(),expires_at_ms:Date.now()+300000};
}
async function prepareFunding(ctx: ProgramContext, program: ProgramState, key: string): Promise<void> {
  program.funding ??= await reserveAccountResources(ctx.env,ctx.owner,`program_${await sha256hex(program.worker_id)}`);
  await writeChunkJson(ctx.state.storage,key,program);
  for(const unit of ['dynamic_worker_creation_day','dynamic_worker_request','dynamic_worker_cpu_slot_100ms'])await requireResource(ctx.env,program.funding,`program:${unit}`,'worker',unit);
}
async function settleFunding(ctx: ProgramContext, program: ProgramState, key: string): Promise<void> {
  if(!program.funding||!program.native_receipt)return;
  for(const unit of ['dynamic_worker_creation_day','dynamic_worker_request'])await recordResource(ctx.env,program.funding,`program:${unit}`,'worker',unit,1);
  if(program.valid_frame)await recordResource(ctx.env,program.funding,'program:dynamic_worker_cpu_slot_100ms','worker','dynamic_worker_cpu_slot_100ms',1);
  else return;
  await finishRun(ctx.env,program.funding); await writeChunkJson(ctx.state.storage,key,program);
}

export async function executeProgram(ctx: ProgramContext, call: ToolCall, declarations: Value[], dispatchNested: NestedDispatcher, mcp?: McpSnapshot): Promise<ToolResult> {
  if(!isProgrammaticTool(call.name)||!programmaticRequested(declarations))return fail('program_not_admitted');
  const sourceId=call.call_id??call.id;if(!sourceId)return fail('program_operation_identity_missing');
  const operation=ctx.round===undefined?sourceId:operationIdentity(ctx,call,'call');
  const key=`typescript:programmatic:v1:${await sha256hex(stringifyJson([ctx.owner,ctx.sessionId,operation]))}`;
  let program=await readChunkJson<ProgramState>(ctx.state.storage,key);
  if(program&&(program.owner!==ctx.owner||program.session!==ctx.sessionId||program.operation_identity!==operation||ctx.round===undefined&&program.response!==ctx.responseId||program.argument_hash!==await sha256hex(call.arguments)))return fail('program_operation_conflict',409);
  if(!program){
    if(ctx.maxCalls!==undefined&&(!Number.isSafeInteger(ctx.maxCalls)||ctx.maxCalls<1))return fail('tool_budget_exceeded',429);
    program=await createState(ctx,call,declarations,mcp);
  }
  if(program.module){await writeChunkJson(ctx.state.storage,`${key}:runtime`,{module:program.module,module_sha256:program.module_sha256});delete program.module;await writeChunkJson(ctx.state.storage,key,program);}
  if(program.phase==='complete'||program.phase==='incomplete'){await settleFunding(ctx,program,key);return {output:program.result??stringifyJson({error:{code:program.error??'program_runtime_lost'}}),items:program.items.some(item=>item.type==='program_output')?program.items:[...program.items,outputItem(program)]};}
  if(program.phase==='known'&&program.terminal){
    await settleFunding(ctx,program,key);program.phase=program.terminal;await publish(ctx,program,key,[outputItem(program)]);return {output:program.result??stringifyJson({error:{code:program.error??'program_execution_failed'}}),items:program.items};
  }
  if(program.phase==='dispatched'||program.phase==='known'){
    program.phase='incomplete';program.error='program_runtime_lost';await publish(ctx,program,key,[outputItem(program)]);
    await settleFunding(ctx,program,key);return {output:stringifyJson({error:{code:program.error}}),items:program.items};
  }
  await publish(ctx,program,key,[programItem(program)]);
  await prepareFunding(ctx,program,key);
  if(Date.now()-program.admitted_at_ms>30000||Math.floor(Date.now()/86400000)!==Math.floor(program.admitted_at_ms/86400000))return fail('programmatic_funding_admission_expired',409);
  const controller=new AbortController(), onAbort=()=>controller.abort();ctx.signal?.addEventListener('abort',onAbort,{once:true});
  if(ctx.signal?.aborted)controller.abort();
  let writer: WritableStreamDefaultWriter<Uint8Array>|undefined, reader: FrameReader|undefined;
  try {
    if(controller.signal.aborted)return fail('program_cancelled',409);
    const runtime=await readChunkJson<{module:string;module_sha256:string}>(ctx.state.storage,`${key}:runtime`);
    if(!runtime||runtime.module_sha256!==program.module_sha256||await sha256hex(runtime.module)!==program.module_sha256)return fail('program_runtime_identity_conflict');
    const code: WorkerLoaderWorkerCode={compatibilityDate:'2026-10-25',compatibilityFlags:['no_nodejs_compat','no_nodejs_compat_v2','allow_eval_during_startup'],mainModule:'program.js',modules:{'program.js':runtime.module},globalOutbound:null,env:{},tails:[],limits:{cpuMs:100,subRequests:0}};
    const loader=ctx.env.PROGRAM_LOADER as WorkerLoader;
    program.phase='dispatched'; await writeChunkJson(ctx.state.storage,key,program);
    const stub=loader.get(program.worker_id,()=>code).getEntrypoint();
    const channel=new TransformStream<Uint8Array,Uint8Array>();writer=channel.writable.getWriter();
    const started=Date.now();
    const pending=stub.fetch(new Request('https://program.invalid/run',{method:'POST',headers:{'Content-Type':'application/x-ndjson'},body:channel.readable,signal:controller.signal}));
    await bounded(writer.write(encoder.encode(`${stringifyJson({op:'start',program_id:program.call_id,tools:program.grants.map(grant=>({path:grant.path,kind:grant.kind})),max_calls:program.max_calls??MAX_CALLS,max_output_bytes:MAX_VALUE})}\n`)),program.expires_at_ms,controller.signal);
    const response=await bounded(pending,program.expires_at_ms,controller.signal);
    program.native_receipt={started_at_ms:started,response_at_ms:Date.now()};await writeChunkJson(ctx.state.storage,key,program);
    if(response.status!==200||response.headers.get('Content-Type')?.split(';')[0]?.trim()!=='application/x-ndjson'||!response.body)return fail('invalid_program_runtime_reply');
    reader=new FrameReader(response.body);
    for(let round=0;round<514;round++){
      const frame=await reader.next(program.expires_at_ms,controller.signal);checkFrame(frame,program);program.valid_frame=true;await writeChunkJson(ctx.state.storage,key,program);
      if(frame.status!=='paused'){
        program.terminal=frame.status==='completed'?'complete':'incomplete';program.phase='known';program.result=frame.result;program.error=frame.error;
        await writeChunkJson(ctx.state.storage,key,program);await settleFunding(ctx,program,key);
        program.phase=program.terminal;await publish(ctx,program,key,[outputItem(program)]);
        return {output:program.result??stringifyJson({error:{code:program.error??'program_execution_failed'}}),items:program.items};
      }
      const batch: {call:NestedCall;grant:ProgramGrant}[]=[];
      for(const proposed of frame.calls){
        if(!Number.isInteger(proposed.sequence)||!Array.isArray(proposed.target)||!validPath(proposed.target))return fail('invalid_program_runtime_reply');
        const grant=program.grants.find(grant=>canonical(grant.path)===canonical(proposed.target));if(!grant)return fail('programmatic_tool_not_allowed');
        await validateProgrammaticValue(grant,proposed.arguments);
        let nested=program.calls[proposed.sequence];
        if(nested){if(canonical(nested.target)!==canonical(proposed.target)||canonical(nested.arguments)!==canonical(proposed.arguments))return fail('program_replay_conflict');}
        else{
          if(proposed.sequence!==program.calls.length||program.calls.length>=(program.max_calls??MAX_CALLS))return fail('program_sequence_conflict');
          const identity=await sha256hex(stringifyJson([program.call_id,proposed.sequence,proposed.target,proposed.arguments]));
          nested={...proposed,call_id:`call_${identity}`,item_id:`pcall_${identity}`,phase:'prepared'};program.calls.push(nested);
        }
        batch.push({call:nested,grant});
      }
      bytes(program.calls,4*1024*1024,'program_journal_limit');await writeChunkJson(ctx.state.storage,key,program);
      const dispatched=batch.filter(entry=>entry.call.phase==='prepared');
      if(batch.some(entry=>entry.call.phase==='dispatched'))return fail('program_call_outcome_unknown',409);
      for(const entry of dispatched){if(ctx.beforeCall)await ctx.beforeCall(entry.call.call_id,entry.grant);entry.call.phase='dispatched';}
      await publish(ctx,program,key,dispatched.map(entry=>callItem(program,entry.call,entry.grant)));
      const clientCalls=dispatched.filter(entry=>entry.grant.target==='client').map(({call:nested,grant})=>({grant,call:{call_id:nested.call_id,name:grant.path.at(-1)!,arguments:grant.kind==='custom'?String(nested.arguments):stringifyJson(nested.arguments)},arguments:nested.arguments,publicCall:callItem(program,nested,grant)}));
      if(clientCalls.length&&ctx.onClientCalls)await ctx.onClientCalls(clientCalls,{programCallId:program.call_id,expiresAt:program.expires_at_ms});
      let committing=Promise.resolve();
      const results=await Promise.all(batch.map(async entry=>{
        const nested=entry.call,grant=entry.grant;
        if(nested.phase!=='known'){
          const item=callItem(program,nested,grant);
          const invocation:ToolCall={call_id:nested.call_id,name:grant.alias??grant.path.at(-1)!,arguments:grant.kind==='custom'?String(nested.arguments):stringifyJson(nested.arguments)};
          const result=await bounded(dispatchNested(grant,invocation,nested.arguments,item,{programCallId:program.call_id,expiresAt:program.expires_at_ms}),program.expires_at_ms,controller.signal);await validateProgrammaticValue(grant,result,true);
          const previous=committing;let release!:()=>void;committing=new Promise<void>(resolve=>{release=resolve;});
          await previous;
          try{
            nested.result=result;nested.phase='known';nested.resolution_order=program.calls.filter(call=>call.phase==='known').length-1;
            await publish(ctx,program,key,[resultItem(program,nested,grant)]);
          }finally{release();}
        }
        return {sequence:nested.sequence,result:nested.result,resolution_order:nested.resolution_order};
      }));
      await bounded(writer.write(encoder.encode(`${bytes({op:'resume',program_id:program.call_id,results})}\n`)),program.expires_at_ms,controller.signal);
    }
    return fail('program_frame_limit');
  } catch(error) {
    if(program.phase==='known'&&program.terminal){await writeChunkJson(ctx.state.storage,key,program);throw new HttpError(503,'program_settlement_pending');}
    program.phase='incomplete';program.error=error instanceof HttpError?error.code:'program_execution_failed';
    await publish(ctx,program,key,[outputItem(program)]);await settleFunding(ctx,program,key);
    return {output:stringifyJson({error:{code:program.error}}),items:program.items};
  } finally {
    controller.abort();ctx.signal?.removeEventListener('abort',onAbort);await reader?.close();try{await writer?.abort();}catch{}
  }
}
