import type { Value } from '../provider.js';
import type { McpSnapshot } from './mcp.js';
import { HttpError, encoder, sha256hex } from '../util.js';
import { validateClientRequest, validateToolInstance, validateToolSchema, projectClientOutput } from '../client-tools.js';
import { canonicalJson, cloneJson, parseJson, stringifyJson } from '../json.js';

export const SEARCH_ALIAS = '__agents_tool_search';
export const INVOKE_ALIAS = '__agents_invoke_discovered';
export interface DiscoveryKey { kind: string; name: string; namespace?: string }
export interface DiscoveryEntry {
  key: DiscoveryKey; tool: Value; namespace_description?: string; deferred: boolean;
  initial: boolean; loaded_from?: string; alias: string; mcp?: boolean;
}
interface Receipt { id: string; digest: string; keys: string[] }
export interface DiscoveryState {
  entries: DiscoveryEntry[]; search?: { execution: 'server'|'client'; parameters: Value; description?: string };
  loaded: string[]; client_receipts: Receipt[]; server_receipts: Receipt[]; pending_search: string[];
  reserved_names: string[]; bridge: true; input_origins: string[];
}
interface CompileOptions { input?: Value[]; inherited?: DiscoveryState; reservedNames?: string[]; mcp?: McpSnapshot; pendingSearch?: string[] }
const allowedFields=['type','name','description','parameters','strict','format','output_schema','allowed_callers','defer_loading'];
const searchSchema={type:'object',properties:{query:{type:'string',maxLength:4096},paths:{type:'array',maxItems:32,items:{type:'string',maxLength:256}}},additionalProperties:false};
function fail(code:string,status=400):never{throw new HttpError(status,code);}
const keyId=(key:DiscoveryKey)=>canonicalJson(key);
const pathOf=(key:DiscoveryKey)=>key.namespace?`${key.namespace}.${key.name}`:key.name;
function same(a:Value,b:Value):boolean{return canonicalJson(a)===canonicalJson(b);}
function plain(value:Value):boolean{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function declaration(value:Value):Value{return Object.fromEntries(allowedFields.filter(key=>Object.hasOwn(value,key)).map(key=>[key,cloneJson(value[key])]))}
function callerAllowed(tool:Value,caller:'direct'|'programmatic'):boolean{return tool.allowed_callers==null?caller==='direct':Array.isArray(tool.allowed_callers)&&tool.allowed_callers.includes(caller);}
async function aliasFor(key:DiscoveryKey):Promise<string>{
  if(!key.namespace&&key.kind!=='custom')return key.name;
  const parts=[key.kind,key.namespace??'',key.name].map(value=>encoder.encode(value));
  const bytes=new Uint8Array(parts.reduce((n,part)=>n+8+part.length,0));let offset=0;
  for(const part of parts){new DataView(bytes.buffer).setBigUint64(offset,BigInt(part.length));offset+=8;bytes.set(part,offset);offset+=part.length;}
  return `__agents_${key.kind==='custom'?'custom':'ns'}_${(await sha256hex(bytes)).slice(0,40)}`;
}
async function add(state:DiscoveryState,tool:Value,namespace?:string,namespaceDescription?:string,initial=true,alias?:string,mcp=false):Promise<DiscoveryEntry>{
  if(state.entries.length>=1024) return fail('tool_registry_limit');
  if(!['function','custom'].includes(tool.type)||typeof tool.name!=='string'||! /^[A-Za-z0-9_-]{1,256}$/.test(tool.name)||tool.name.startsWith('__agents_')||namespace!==undefined&&!namespace.split('.').every(part=>/^[A-Za-z0-9_-]{1,256}$/.test(part)))return fail('invalid_discovery_tool');
  if(!namespace&&state.reserved_names.includes(tool.name))return fail('discovered_tool_shadows_harness');
  validateClientRequest({tools:[tool]});
  if(tool.allowed_callers!=null&&(!Array.isArray(tool.allowed_callers)||tool.allowed_callers.length>2||tool.allowed_callers.some((v:Value)=>!['direct','programmatic'].includes(v))||new Set(tool.allowed_callers).size!==tool.allowed_callers.length))return fail('invalid_tool_callers');
  const key:DiscoveryKey={kind:tool.type,name:tool.name,...(namespace?{namespace}:{})};
  const resolvedAlias=alias??await aliasFor(key);
  if(state.entries.some(entry=>same(entry.key,key)||entry.alias===resolvedAlias))return fail('duplicate_discovery_tool');
  const entry:DiscoveryEntry={key,tool:declaration(tool),namespace_description:namespaceDescription,deferred:tool.defer_loading===true,initial,alias:resolvedAlias,...(mcp?{mcp:true}:{})};
  state.entries.push(entry);if(!entry.deferred)state.loaded.push(keyId(key));return entry;
}
async function addDeclarations(state:DiscoveryState,tools:Value[],namespace?:string,description?:string,initial=true):Promise<DiscoveryEntry[]>{
  if(!Array.isArray(tools)||state.entries.length+tools.length>1024)return fail('tool_registry_limit');
  const entries:DiscoveryEntry[]=[];
  for(const tool of tools){
    if(tool.type==='namespace'){
      if(typeof tool.name!=='string'||! /^[A-Za-z0-9_-]{1,256}$/.test(tool.name))return fail('invalid_discovery_namespace');
      entries.push(...await addDeclarations(state,tool.tools,namespace?`${namespace}.${tool.name}`:tool.name,tool.description,initial));
    }else if(['function','custom'].includes(tool.type))entries.push(await add(state,tool,namespace,description,initial));
  }
  return entries;
}
export async function compileDiscovery(tools:Value[],options:CompileOptions={}):Promise<DiscoveryState|undefined>{
  const needed=tools.some(tool=>['namespace','custom','tool_search'].includes(tool.type)||tool.allowed_callers!=null||tool.defer_loading===true);
  if(!needed)return undefined;
  const state:DiscoveryState={entries:[],loaded:[],client_receipts:[],server_receipts:[],pending_search:[...(options.pendingSearch??[])],reserved_names:[...(options.reservedNames??[])],bridge:true,input_origins:[]};
  await addDeclarations(state,tools);
  const searches=tools.filter(tool=>tool.type==='tool_search');if(searches.length>1)return fail('duplicate_tool_search');
  if(searches.length){const tool=searches[0],execution=tool.execution??'server';if(!['server','client'].includes(execution))return fail('invalid_tool_search_execution');const parameters=tool.parameters??searchSchema;validateToolSchema(parameters);if(execution==='server'&&Object.keys(parameters.properties??{}).some(key=>!['query','goal','paths'].includes(key)))return fail('unsupported_server_discovery_arguments');state.search={execution,parameters,description:tool.description};}
  if(!state.search&&(state.entries.some(entry=>entry.deferred)||tools.some(tool=>tool.type==='mcp'&&tool.defer_loading)))return fail('deferred_tools_require_tool_search');
  if(options.mcp)await registerDiscoveryMcp(state,options.mcp);
  const input=options.input??[];
  if(options.inherited)await inheritDiscovery(state,options.inherited,input);
  return state;
}
export async function registerDiscoveryMcp(state:DiscoveryState,snapshot:McpSnapshot):Promise<void>{
  for(const server of snapshot.servers)for(const tool of server.tools){
    const key={kind:'function',name:tool.name,namespace:server.label};
    const existing=state.entries.find(entry=>same(entry.key,key));
    if(existing){if(!existing.mcp||existing.alias!==tool.alias)return fail('duplicate_discovery_tool');continue;}
    const callers=[...(server.direct?['direct']:[]),...(server.programmatic?['programmatic']:[])];
    await add(state,{type:'function',name:tool.name,description:tool.description??'',parameters:tool.input_schema,strict:true,allowed_callers:callers,defer_loading:server.deferred},server.label,server.description,true,tool.alias,true);
  }
}
function group(state:DiscoveryState,keys:string[]):Value[]{
  const output:Value[]=[];
  for(const entry of state.entries.filter(entry=>keys.includes(keyId(entry.key)))){
    if(!entry.key.namespace){output.push(cloneJson(entry.tool));continue;}
    let namespace=output.find(tool=>tool.type==='namespace'&&tool.name===entry.key.namespace);
    if(!namespace){namespace={type:'namespace',name:entry.key.namespace,description:entry.namespace_description??'',tools:[]};output.push(namespace);}
    namespace.tools.push(cloneJson(entry.tool));
  }
  return output;
}
function bridgeTool(entry:DiscoveryEntry):Value{
  if(entry.key.kind==='custom'){
    let description=(entry.tool.description??'')+'\nReturn the raw tool input in the input string. The server validates the complete input before this caller tool is published; invalid input ends the response without an automatic repair request.';
    if(entry.tool.format?.type==='grammar')description+=`\nThe input must match this ${entry.tool.format.syntax==='lark'?'Lark':'regex'} grammar:\n${entry.tool.format.definition}`;
    return {type:'function',name:entry.alias,description,strict:true,parameters:{type:'object',properties:{input:{type:'string',maxLength:65536}},required:['input'],additionalProperties:false}};
  }
  const tool={...entry.tool,name:entry.alias};delete tool.defer_loading;delete tool.allowed_callers;delete tool.output_schema;return tool;
}
export function renderDiscovery(state:DiscoveryState,declarations:Value[]):Value[]{
  const retained=declarations.filter(tool=>!['namespace','tool_search'].includes(tool.type)&&!state.entries.some(entry=>!entry.key.namespace&&tool.type===entry.key.kind&&tool.name===entry.key.name));
  const rendered=state.entries.filter(entry=>entry.initial&&!entry.deferred&&!entry.mcp&&callerAllowed(entry.tool,'direct')).map(bridgeTool);
  if(state.search){
    const overview:Value[]=[],namespaces=new Set<string>();
    for(const entry of state.entries.filter(entry=>entry.initial&&entry.deferred)){
      if(entry.key.namespace){if(!namespaces.has(entry.key.namespace)){namespaces.add(entry.key.namespace);overview.push({namespace:entry.key.namespace,description:entry.namespace_description??''});}}
      else overview.push({name:entry.key.name,description:entry.tool.description??null});
    }
    rendered.push({type:'function',name:SEARCH_ALIAS,description:`Discover and load deferred tools. Search by exact paths or a short query. Invoke loaded tools only through __agents_invoke_discovered; their qualified names are not standalone function declarations. Inventory: ${stringifyJson(overview)}`,parameters:state.search.parameters});
  }
  if(state.search&&state.entries.some(entry=>entry.deferred||!entry.initial))rendered.push({type:'function',name:INVOKE_ALIAS,description:'Call one tool already loaded by tool search. Use its qualified name and follow the loaded JSON parameter schema. For a custom tool use kind=custom and arguments={input: raw_text}. Never invoke an unloaded tool.',parameters:{type:'object',properties:{tool:{type:'string',maxLength:256},kind:{type:'string',enum:['function','custom']},arguments:{type:'object'}},required:['tool','arguments'],additionalProperties:false}});
  return [...retained,...rendered];
}
export function programmaticDiscoveryDeclarations(state:DiscoveryState):Value[]{return group(state,state.entries.filter(entry=>!entry.mcp&&state.loaded.includes(keyId(entry.key))).map(entry=>keyId(entry.key))).map(tool=>tool.type==='namespace'?{...tool,tools:tool.tools.map((child:Value)=>({...child,defer_loading:false}))}:{...tool,defer_loading:false});}
function choiceMatches(choice:Value,item:Value):boolean{
  if(item.type==='tool_search_call')return choice.type==='tool_search';
  if(item.type==='mcp_call')return choice.type==='mcp'&&choice.server_label===item.server_label&&(choice.name==null||choice.name===item.name);
  const type=item.type==='custom_tool_call'?'custom':item.type==='function_call'?'function':String(item.type).replace(/_call$/,'');
  return choice.type===type&&(type!=='function'&&type!=='custom'||choice.name===item.name&&(choice.namespace??null)===(item.namespace??null));
}
export function discoveryAllowed(choice:Value,item:Value):boolean{
  if(choice==null||typeof choice==='string'&&choice!=='none')return true;if(choice==='none')return false;
  return choice.type==='allowed_tools'?Array.isArray(choice.tools)&&choice.tools.some((tool:Value)=>choiceMatches(tool,item)):choiceMatches(choice,item);
}
export function restoreDiscoveryItem(state:DiscoveryState,raw:Value,choice?:Value,caller:'direct'|'programmatic'='direct'):Value{
  let item=cloneJson(raw),entry:DiscoveryEntry|undefined;
  if(raw.type==='function_call'&&raw.name===SEARCH_ALIAS){
    if(!state.search)return fail('undeclared_tool_search');let args:Value;try{args=parseJson(raw.arguments);}catch{return fail('invalid_tool_search_arguments');}
    if(!plain(args)||!validateToolInstance(state.search.parameters,args))return fail('invalid_tool_search_arguments');
    item={type:'tool_search_call',execution:state.search.execution,call_id:state.search.execution==='client'?raw.call_id:null,arguments:args,...(raw.id?{id:raw.id}:{}),status:raw.status??'completed'};
  }else if(raw.type==='function_call'&&raw.name===INVOKE_ALIAS){
    if(!state.search)return fail('undeclared_discovery_invoker');let envelope:Value;try{envelope=parseJson(raw.arguments);}catch{return fail('invalid_discovery_call');}
    if(!plain(envelope)||Object.keys(envelope).some(key=>!['tool','kind','arguments'].includes(key))||typeof envelope.tool!=='string'||!plain(envelope.arguments))return fail('invalid_discovery_call');
    entry=state.entries.find(entry=>pathOf(entry.key)===envelope.tool&&entry.key.kind===(envelope.kind??'function'));
    if(!entry)return fail('undeclared_discovered_tool');
    item.name=entry.key.name;if(entry.key.namespace)item.namespace=entry.key.namespace;
    if(entry.key.kind==='custom'){if(typeof envelope.arguments.input!=='string'||Object.keys(envelope.arguments).some(key=>key!=='input'))return fail('invalid_custom_input');item.type='custom_tool_call';item.input=envelope.arguments.input;delete item.arguments;}else item.arguments=stringifyJson(envelope.arguments);
  }else if(['function_call','custom_tool_call'].includes(raw.type)){
    entry=state.entries.find(entry=>entry.alias===raw.name||entry.key.name===raw.name&&(entry.key.namespace??null)===(raw.namespace??null)&&entry.key.kind===(raw.type==='custom_tool_call'?'custom':'function'));
    if(entry&&raw.name===entry.alias){item.name=entry.key.name;if(entry.key.namespace)item.namespace=entry.key.namespace;if(entry.key.kind==='custom'&&raw.type==='function_call'){let args:Value;try{args=parseJson(raw.arguments);}catch{return fail('invalid_custom_input');}if(!plain(args)||Object.keys(args).some(key=>key!=='input')||typeof args.input!=='string')return fail('invalid_custom_input');item.type='custom_tool_call';item.input=args.input;delete item.arguments;}}
  }
  if(!discoveryAllowed(choice,entry?.mcp?{type:'mcp_call',server_label:entry.key.namespace,name:entry.key.name}:item))return fail('provider_allowed_tools_policy_violation');
  if(['function_call','custom_tool_call'].includes(item.type)){
    if(caller==='direct'&&item.caller?.type&&item.caller.type!=='direct')return fail('untrusted_programmatic_caller');
    if(!entry&&item.name?.startsWith('__agents_'))return fail('undeclared_discovery_tool');
    if(entry){
      if(!state.loaded.includes(keyId(entry.key)))return fail('deferred_tool_not_loaded');
      if(!callerAllowed(entry.tool,caller))return fail('tool_caller_not_allowed');
      const validation={...entry.tool,name:item.name};
      if(item.status!=='incomplete'&&item.status!=='in_progress')projectClientOutput(item,[item.namespace?{type:'namespace',name:item.namespace,tools:[validation]}:validation]);
    }
  }
  return item;
}
export function isDiscoverySearch(state:DiscoveryState|undefined,name:string):boolean{return !!state?.search&&state.search.execution==='server'&&name===SEARCH_ALIAS;}
export function discoveredMcpAlias(state:DiscoveryState,item:Value):string|undefined{
  const entry=state.entries.find(entry=>entry.mcp&&entry.key.name===item.name&&entry.key.namespace===item.namespace);
  return entry&&state.loaded.includes(keyId(entry.key))?entry.alias:undefined;
}

export function selectDiscoveryChoice(state:DiscoveryState,choice:Value):void{
  if(!choice||!['function','custom','mcp'].includes(choice.type))return;
  for(const entry of state.entries){
    const selected=choice.type==='mcp'?entry.mcp&&choice.server_label===entry.key.namespace&&choice.name===entry.key.name:choice.type===entry.key.kind&&choice.name===entry.key.name&&(choice.namespace??null)===(entry.key.namespace??null);
    if(selected){entry.deferred=false;if(!state.loaded.includes(keyId(entry.key)))state.loaded.push(keyId(entry.key));}
  }
}
export function rewriteDiscoveryChoice(state:DiscoveryState,choice:Value):Value{
  if(!plain(choice))return choice;
  if(choice.type==='tool_search')return {type:'function',name:SEARCH_ALIAS};
  if(choice.type==='allowed_tools'){
    if(!Array.isArray(choice.tools))return fail('invalid_tool_choice');
    const tools:Value[]=[];
    for(const tool of choice.tools){
      const entry=state.entries.find(entry=>entry.key.kind===tool.type&&entry.key.name===tool.name&&(entry.key.namespace??null)===(tool.namespace??null));
      const rewritten=entry?.deferred?{type:'function',name:INVOKE_ALIAS}:rewriteDiscoveryChoice(state,tool);
      if(!tools.some(old=>same(old,rewritten)))tools.push(rewritten);
    }
    return {...choice,tools};
  }
  if(!choice.namespace&&choice.type!=='custom')return choice;
  const entry=state.entries.find(entry=>entry.key.kind===choice.type&&entry.key.name===choice.name&&(entry.key.namespace??null)===(choice.namespace??null));
  if(!entry)return fail('tool_choice_unavailable');
  return {type:'function',name:entry.alias};
}
function normalizeOutput(item:Value):Value{
  const value=cloneJson(item);
  if(value.type==='function_call_output'&&Array.isArray(value.output)&&value.output.length===1&&value.output[0].type==='input_text'&&Object.keys(value.output[0]).length===2)value.output=value.output[0].text;
  return value;
}
export async function discoveryOutputDigest(item:Value):Promise<string>{return sha256hex(canonicalJson(normalizeOutput(item)));}
function asNative(value:Value):Value[]{
  if(value._native_item)return [value._native_item];
  if(value.role==='tool')return [{type:'function_call_output',call_id:value.tool_call_id,output:value.content}];
  return [value];
}
export async function inheritDiscovery(state:DiscoveryState,previous:DiscoveryState,items:Value[]):Promise<void>{
  const origins=new Set<string>();
  for(const item of items.flatMap(asNative))origins.add(await discoveryOutputDigest(item));
  for(const entry of state.entries){
    const prior=previous.entries.find(prior=>same(prior.key,entry.key)&&same(prior.tool,entry.tool));
    if(!prior||!previous.loaded.includes(keyId(prior.key))||entry.deferred&&(!prior.loaded_from||!origins.has(prior.loaded_from)))continue;
    if(!state.loaded.includes(keyId(entry.key)))state.loaded.push(keyId(entry.key));entry.loaded_from=prior.loaded_from;
  }
  for(const prior of previous.entries.filter(entry=>!entry.initial&&entry.loaded_from&&origins.has(entry.loaded_from))){
    if(state.entries.some(entry=>same(entry.key,prior.key))||!prior.key.namespace&&state.reserved_names.includes(prior.key.name))continue;
    state.entries.push(cloneJson(prior));state.loaded.push(keyId(prior.key));
  }
}
function searchKeys(state:DiscoveryState,args:Value,choice:Value):string[]{
  if(!plain(args)||Object.keys(args).some(key=>!['query','goal','paths'].includes(key)))return fail('invalid_tool_search_arguments');
  const paths=args.paths,query=args.query??args.goal;
  if(paths!==undefined&&(!Array.isArray(paths)||!paths.length||paths.length>32||paths.some((path:Value)=>typeof path!=='string'||encoder.encode(path).length>256)))return fail('invalid_tool_search_paths');
  if(query!==undefined&&(typeof query!=='string'||!query.trim()||encoder.encode(query).length>4096))return fail('invalid_tool_search_query');
  if(paths===undefined&&query===undefined)return fail('tool_search_arguments_empty');
  const terms:string[]=query?.toLowerCase().split(/\s+/)??[];
  return state.entries.filter(entry=>{
    const item=entry.mcp?{type:'mcp_call',server_label:entry.key.namespace,name:entry.key.name}:{type:entry.key.kind==='custom'?'custom_tool_call':'function_call',name:entry.key.name,namespace:entry.key.namespace};
    if((choice==='none'||choice?.type==='allowed_tools')&&!discoveryAllowed(choice,item))return false;
    const path=pathOf(entry.key),haystack=`${path} ${entry.tool.description??''} ${entry.namespace_description??''}`.toLowerCase();
    return paths?.some((value:string)=>value===path||value===entry.key.namespace)||terms.length>0&&terms.every(term=>haystack.includes(term));
  }).slice(0,32).map(entry=>keyId(entry.key));
}
function privateOutput(state:DiscoveryState,callId:string,keys:string[]):Value{return {type:'function_call_output',call_id:callId,output:stringifyJson({tools:group(state,keys),invoke:INVOKE_ALIAS})};}
export async function executeDiscovery(state:DiscoveryState,raw:Value,choice?:Value,executionIdentity?:string):Promise<{output:string;items:Value[];privateOutput:Value}>{
  if(!isDiscoverySearch(state,raw.name))return fail('tool_search_requires_client_output');
  const restored=restoreDiscoveryItem(state,raw,choice),callId=raw.call_id;
  if(typeof callId!=='string'||!callId||callId.length>256)return fail('invalid_tool_search_call_id');
  const args=restored.arguments,digest=await sha256hex(canonicalJson(args)),execution=executionIdentity??callId;
  let receipt=state.server_receipts.find(receipt=>receipt.id===execution);
  if(receipt&&receipt.digest!==digest)return fail('tool_search_idempotency_conflict',409);
  if(!receipt){if(state.server_receipts.length>=1024)return fail('tool_registry_limit');receipt={id:execution,digest,keys:searchKeys(state,args,choice)};state.server_receipts.push(receipt);}
  for(const key of receipt.keys)if(!state.loaded.includes(key))state.loaded.push(key);
  const privateItem=privateOutput(state,callId,receipt.keys),origin=await discoveryOutputDigest(privateItem);
  for(const entry of state.entries)if(receipt.keys.includes(keyId(entry.key)))entry.loaded_from=origin;
  const identity=await sha256hex(execution);
  return {output:privateItem.output,items:[{type:'tool_search_call',id:executionIdentity?`tsc_${identity}`:raw.id??`tsc_${identity}`,execution:'server',call_id:null,status:'completed',arguments:args},{type:'tool_search_output',id:`tso_${identity}`,execution:'server',call_id:null,status:'completed',tools:group(state,receipt.keys)}],privateOutput:privateItem};
}
async function acceptClientOutput(state:DiscoveryState,item:Value,choice?:Value):Promise<Value>{
  if(item.type!=='tool_search_output'||item.execution!=='client'||typeof item.call_id!=='string'||!item.call_id||item.call_id.length>256||!Array.isArray(item.tools)||item.tools.length>128)return fail('invalid_tool_search_output');
  if(item.tools.some((tool:Value)=>!['function','custom','namespace'].includes(tool.type)))return fail('discovery_hosted_binding_required');
  validateClientRequest({tools:item.tools});
  const digest=await sha256hex(canonicalJson(item.tools)),old=state.client_receipts.find(receipt=>receipt.id===item.call_id);
  if(old){if(old.digest!==digest)return fail('tool_search_idempotency_conflict',409);return privateOutput(state,item.call_id,old.keys);}
  if(!state.pending_search.includes(item.call_id))return fail('unexpected_tool_search_output');
  const candidate=cloneJson(state),keys:string[]=[];
  function checkAllowed(tool:Value,namespace?:string):void{
    if(tool.type==='namespace'){for(const child of tool.tools??[])checkAllowed(child,namespace?`${namespace}.${tool.name}`:tool.name);return;}
    if(!['function','custom'].includes(tool.type))return fail('discovery_hosted_binding_required');
    const call={type:tool.type==='custom'?'custom_tool_call':'function_call',name:tool.name,namespace};
    if((choice==='none'||choice?.type==='allowed_tools')&&!discoveryAllowed(choice,call))return fail('tool_search_output_not_allowed');
  }
  for(const tool of item.tools)checkAllowed(tool);
  async function addLoaded(tools:Value[],namespace?:string,description?:string):Promise<void>{
    for(const tool of tools){
      if(tool.type==='namespace'){await addLoaded(tool.tools,namespace?`${namespace}.${tool.name}`:tool.name,tool.description);continue;}
      const key={kind:tool.type,name:tool.name,...(namespace?{namespace}:{})};let entry=candidate.entries.find(entry=>same(entry.key,key));
      if(entry&&!same(entry.tool,declaration(tool)))return fail('discovered_tool_definition_conflict');
      if(!entry)entry=await add(candidate,tool,namespace,description,false);
      const id=keyId(entry.key);if(!candidate.loaded.includes(id))candidate.loaded.push(id);keys.push(id);
    }
  }
  await addLoaded(item.tools);
  const output=privateOutput(candidate,item.call_id,keys),origin=await discoveryOutputDigest(output);
  for(const entry of candidate.entries)if(keys.includes(keyId(entry.key)))entry.loaded_from=origin;
  candidate.client_receipts.push({id:item.call_id,digest,keys});candidate.pending_search=candidate.pending_search.filter(id=>id!==item.call_id);candidate.input_origins.push(origin);
  Object.assign(state,candidate);return output;
}
export async function encodeDiscoveryInput(state:DiscoveryState,items:Value[],choice?:Value):Promise<Value[]>{
  const encoded:Value[]=[];state.input_origins=[];
  for(const raw of items){
    if(raw.type==='tool_search_call'&&raw.execution==='client'){
      if(state.search?.execution!=='client'||typeof raw.call_id!=='string'||!raw.call_id||!validateToolInstance(state.search.parameters,raw.arguments))return fail('invalid_tool_search_call');
      if(!state.pending_search.includes(raw.call_id))state.pending_search.push(raw.call_id);
      encoded.push({type:'function_call',name:SEARCH_ALIAS,call_id:raw.call_id,arguments:stringifyJson(raw.arguments),status:'completed',...(raw.id?{id:raw.id}:{})});continue;
    }
    if(raw.type==='additional_tools'){
      if(raw.role!=='developer')return fail('additional_tools_requires_developer_role');
      const callId=`additional_${await discoveryOutputDigest(raw)}`;state.pending_search.push(callId);
      const output=await acceptClientOutput(state,{type:'tool_search_output',execution:'client',call_id:callId,tools:raw.tools},choice);
      const item={type:'message',role:'developer',content:output.output},origin=await discoveryOutputDigest(item);state.input_origins.push(origin);
      const receipt=state.client_receipts.find(receipt=>receipt.id===callId)!;for(const entry of state.entries)if(receipt.keys.includes(keyId(entry.key)))entry.loaded_from=origin;
      encoded.push(item);continue;
    }
    if(raw.type==='tool_search_output'&&raw.execution==='client'){encoded.push(await acceptClientOutput(state,raw,choice));continue;}
    if(raw.type==='tool_search_output'&&raw.execution==='server'){
      if(state.search?.execution!=='server')return fail('unexpected_tool_search_output');
      const candidate=cloneJson(state);await addObservedServerOutput(candidate,raw);Object.assign(state,candidate);encoded.push(raw);continue;
    }
    const item=cloneJson(raw);
    if(['function_call','custom_tool_call'].includes(raw.type)){
      const entry=state.entries.find(entry=>entry.key.kind===(raw.type==='custom_tool_call'?'custom':'function')&&entry.key.name===raw.name&&(entry.key.namespace??null)===(raw.namespace??null));
      if(entry){item.name=entry.alias;delete item.namespace;if(raw.type==='custom_tool_call'){item.type='function_call';item.arguments=stringifyJson({input:raw.input});delete item.input;}}
    }
    if(raw.type==='custom_tool_call_output')item.type='function_call_output';
    encoded.push(item);
  }
  return encoded;
}
async function addObservedServerOutput(state:DiscoveryState,item:Value):Promise<void>{
  if(!Array.isArray(item.tools)||item.tools.length>128)return fail('invalid_tool_search_output');
  const keys:string[]=[];
  function collect(tools:Value[],namespace?:string):void{
    for(const tool of tools){if(tool.type==='namespace'){collect(tool.tools,namespace?`${namespace}.${tool.name}`:tool.name);continue;}const entry=state.entries.find(entry=>entry.key.kind===tool.type&&entry.key.name===tool.name&&(entry.key.namespace??null)===(namespace??null)&&same(entry.tool,declaration(tool)));if(!entry)return fail('undeclared_discovered_tool');keys.push(keyId(entry.key));}
  }
  collect(item.tools);const digest=await discoveryOutputDigest(item);
  for(const entry of state.entries)if(keys.includes(keyId(entry.key))){if(!state.loaded.includes(keyId(entry.key)))state.loaded.push(keyId(entry.key));if(entry.deferred)entry.loaded_from=digest;}
}

export interface PreparedDiscovery {
  state?: DiscoveryState;
  input: Value[];
  tools: Value[];
  toolChoice: Value;
}
export async function prepareDiscoveryContext(declarations:Value[],input:Value[],choice:Value,options:Omit<CompileOptions,'input'>={}):Promise<PreparedDiscovery>{
  const state=await compileDiscovery(declarations,{...options,input});
  if(!state)return {input,tools:declarations,toolChoice:choice};
  selectDiscoveryChoice(state,choice);
  const encoded=await encodeDiscoveryInput(state,input,choice);
  return {state,input:encoded,tools:renderDiscovery(state,declarations),toolChoice:rewriteDiscoveryChoice(state,choice)};
}
export function loadedDiscoveryMcp(state:DiscoveryState,snapshot:McpSnapshot):McpSnapshot{
  return {servers:snapshot.servers.map(server=>({...server,deferred:false,tools:server.tools.filter(tool=>{
    const entry=state.entries.find(entry=>entry.mcp&&entry.alias===tool.alias);
    return !server.deferred||!!entry&&state.loaded.includes(keyId(entry.key));
  })}))};
}
