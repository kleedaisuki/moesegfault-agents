// Ported from DeepSeek recipe 935817c66f5d6e64838f419692545f06787e485f (MIT; assets/deepseek/LICENSE-RECIPE).
import { copyNumberSources, cloneJson, stringifyJson, compareJsonKeys } from '../json.js';
import { HttpError } from '../util.js';
import { Prompt, markOrderedMap, compactRecipe } from './prompt.js';
import { APPLY_PATCH_DESCRIPTION } from './templates.js';
export type RecordValue = Record<string, any>;
export interface Tool { name: string; description: string; parameters: RecordValue; defer_loading?: boolean; original_namespace?:string; original_name?:string }
export interface Call { id: string; name: string; arguments: string }
export interface Message { role: 'system'|'user'|'assistant'|'tool'; content: Prompt; reasoning?: string; calls?: Call[]; callId?: string; prefix?: boolean; tools?: Tool[] }
export interface Image { url: string; detail: string }
export interface Conversation { messages: Message[]; tools: Tool[]; thinking: boolean; effort: string; required: boolean; format?: RecordValue; images: Image[] }
export function unsupported(code = 'token_count_input_unsupported'): never { throw new HttpError(422, code); }
export function profile(model: string): 'v4' | 'v41' {
  if (model === 'deepseek-flash' || model === 'DeepSeek-V4.1-Flash-1017') return 'v41';
  if (model === 'deepseek-v4-pro' || model === 'DeepSeek-V4-Pro-0813') return 'v4';
  return unsupported('token_count_model_profile_unavailable');
}
function strictSchema(value: RecordValue, allowEmpty = true): RecordValue {
  if (!value || typeof value !== 'object') return unsupported('token_count_tool_unsupported');
  if (Array.isArray(value.type)) return {type:value.type,...(value.description == null ? {} : {description:value.description})};
  if (value.anyOf) return {anyOf:value.anyOf.map((item: RecordValue) => strictSchema(item,allowEmpty)),...(value.description == null ? {} : {description:value.description})};
  if (value.$ref) return {$ref:value.$ref};
  if (value.type === 'object') {
    const properties = Object.fromEntries(Object.entries(value.properties ?? {}).map(([key,child])=>[key,strictSchema(child as RecordValue,false)]));
    markOrderedMap(properties);
    const keys = Object.keys(properties).sort(compareJsonKeys);
    if (!allowEmpty && !keys.length || value.additionalProperties === true) return unsupported('token_count_tool_unsupported');
    if (value.required && (value.required.length !== keys.length || new Set(value.required).size !== keys.length || value.required.some((key: string)=>!keys.includes(key)))) return unsupported('token_count_tool_unsupported');
    return {type:'object',properties,additionalProperties:false,required:keys,...(value.description == null?{}:{description:value.description}),...(value.$def == null?{}:{$def:Object.fromEntries(Object.entries(value.$def).map(([key,child])=>[key,strictSchema(child as RecordValue,false)]))})};
  }
  const fields: Record<string,string[]> = {string:['description','pattern','format','enum'],number:['description','const','default','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf'],integer:['description','const','default','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf'],boolean:['description'],array:['items','description'],null:['description']};
  if (!fields[value.type]) return unsupported('token_count_tool_unsupported');
  const result: RecordValue={type:value.type};copyNumberSources(value,result);
  for (const key of fields[value.type]) if(value[key]!=null)result[key]=key==='items'?strictSchema(value[key],false):value[key];
  return result;
}
function declared(input: RecordValue[], version: string, reserved = new Set(input.filter(tool=>tool.type==='function').map(tool=>tool.name)), used = new Set<string>()): Tool[] {
  const result: Tool[] = [];
  const add = (tool: RecordValue, namespace?: RecordValue) => {
    if (tool.type === 'namespace') { if(typeof tool.name!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name))unsupported('token_count_tool_unsupported');for (const member of tool.tools ?? []) add(member, tool); return; }
    if (tool.type === 'custom') {
      if (namespace) return unsupported('token_count_tool_unsupported');
      if (tool.name !== 'apply_patch') return unsupported('token_count_tool_unsupported');
      if(used.has('apply_patch'))unsupported('token_count_tool_unsupported');used.add('apply_patch');
      result.push({ name: 'apply_patch', description: version === 'v4' ? APPLY_PATCH_DESCRIPTION.replace('envelope:\n\n*** Begin Patch','envelope:\n*** Begin Patch') : APPLY_PATCH_DESCRIPTION, parameters: { type:'object', additionalProperties:false, properties:{ input:{ type:'string', description:'The entire contents of the apply_patch command (the *** Begin Patch ... *** End Patch envelope).' } }, required:['input'] } });
      return;
    }
    if (tool.type !== 'function' && !(tool.type === 'tool_search' && version === 'v41' && tool.execution === 'client')) return unsupported('token_count_tool_unsupported');
    let name = tool.type === 'tool_search' ? 'tool_search' : tool.name;
    if(typeof name!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(name))unsupported('token_count_tool_unsupported');
    if (namespace) name = version === 'v41' ? `${namespace.name}::${name}` : namespace.name.endsWith('_') || name.startsWith('_') ? namespace.name + name : `${namespace.name}__${name}`;
    if (!namespace && used.has(name)) return unsupported('token_count_tool_unsupported');
    const base = name; let suffix = 0;
    while (used.has(name) || namespace && reserved.has(name)) name = `${base}_${++suffix}`;
    used.add(name);
    let parameters = tool.parameters ?? (tool.strict ? {type:'object',properties:{},additionalProperties:false,required:[]} : {});
    if (typeof parameters !== 'object' || Array.isArray(parameters) || parameters === null) return unsupported('token_count_tool_unsupported');
    if (tool.strict) {if(parameters.type !== 'object') return unsupported('token_count_tool_unsupported');parameters = strictSchema(parameters);}
    else if(tool.parameters != null && parameters.type !== 'object') return unsupported('token_count_tool_unsupported');
    result.push({ name, description: namespace?.description && version === 'v41' ? `${namespace.description}\n${tool.description ?? ''}` : tool.description ?? '', parameters, defer_loading: false, ...(namespace?{original_namespace:namespace.name,original_name:tool.name}:{}) });
  };
  for (const tool of input) add(tool);
  return result;
}
export function convert(model: string, body: RecordValue): Conversation {
  const ordered = (value: any): any => {
    if(typeof value==='number'&&!Number.isFinite(value))unsupported();
    if(!value||typeof value!=='object')return value;
    const target=Array.isArray(value)?value.map(ordered):Object.fromEntries(Object.keys(value).sort(compareJsonKeys).map(key=>[key,ordered(value[key])]));
    copyNumberSources(value,target);if(!Array.isArray(target))markOrderedMap(target);return target;
  };
  body = ordered(body);
  const version = profile(model), images: Image[] = [];
  const thinking = body.reasoning?.effort !== 'none', effort = body.reasoning?.effort ?? 'high';
  const discoveries = new Map<RecordValue,Tool[]>(), usedNames=new Set<string>();
  const declarations=[...(body.tools ?? []),...(Array.isArray(body.input)?body.input.filter(item=>item.type==='tool_search_output').flatMap(item=>item.tools ?? []):[])];
  const reservedNames=new Set<string>(declarations.filter(tool=>tool.type==='function').map(tool=>tool.name));
  let tools = declared(body.tools ?? [], version,reservedNames,usedNames);
  for (const item of Array.isArray(body.input) ? body.input : []) if(item.type==='tool_search_output') {
    if(version!=='v41'||item.execution!=='client')unsupported('token_count_tool_unsupported');
    const definitions=declared(item.tools ?? [],version,reservedNames,usedNames).map(tool=>({...tool,defer_loading:true}));
    discoveries.set(item,definitions);tools.push(...definitions);
  }
  let required = body.tool_choice === 'required' || typeof body.tool_choice === 'object';
  if (body.tool_choice === 'none') tools = [];
  if (body.tool_choice?.name) tools = tools.filter(tool => tool.name === body.tool_choice.name);
  if (required && thinking) unsupported();
  const content = (value: unknown, toolOutput = false): Prompt => {
    if (typeof value === 'string') return new Prompt().plain(value);
    if (!Array.isArray(value)) return new Prompt();
    const prompt = new Prompt();
    for (let i = 0; i < value.length; i++) {
      const part = value[i] as RecordValue;
      if (i) prompt.plain('\n\n');
      if (part.type === 'input_text' || !toolOutput && part.type === 'output_text') { prompt.plain(part.text); continue; }
      if (part.type !== 'input_image') unsupported('token_count_media_unsupported');
      if (version === 'v4') unsupported('token_count_model_vision_unsupported');
      if (typeof part.image_url !== 'string' || part.file_id) unsupported('token_count_image_not_prepared');
      images.push({ url: part.image_url, detail: part.detail ?? 'auto' }); prompt.special('<｜image｜>');
    }
    return prompt;
  };
  const messages: Message[] = [];
  if (body.instructions) messages.push({ role:'system', content:content(body.instructions) });
  const input: RecordValue[] = typeof body.input === 'string' ? [{role:'user',content:body.input}] : body.input ?? [];
  if(Array.isArray(body.input)&&!body.input.length)unsupported();
  const calls: Call[] = [], outputs = new Map<string, Message[]>(), resolved = new Set<string>(), pendingDeclarations: Tool[][] = [];
  const flush = () => {
    if (!calls.length) return;
    if (calls.some(call => !outputs.has(call.id))) unsupported();
    calls.sort((a,b) => compareJsonKeys(a.id,b.id));
    let last = messages.at(-1);
    if (last?.role !== 'assistant') { last = {role:'assistant',content:new Prompt()}; messages.push(last); }
    last.calls = [...last.calls ?? [], ...calls];
    for (const call of calls) { messages.push(...outputs.get(call.id)!); resolved.add(call.id); }
    for(const definitions of pendingDeclarations) {const selected=definitions.filter(tool=>tools.some(value=>value.name===tool.name));if(selected.length)messages.push({role:'system',content:new Prompt(),tools:selected});}
    calls.length = 0; outputs.clear(); pendingDeclarations.length=0;
  };
  const consumed = new Set<RecordValue>();
  for (let position=0;position<input.length;position++) {
    const item=input[position];if(consumed.has(item))continue;
    if (item.encrypted_content != null) unsupported('token_count_encrypted_reasoning_unsupported');
    const kind = item.type ?? 'message';
    if (['function_call','custom_tool_call','tool_search_call'].includes(kind)) {
      if (kind === 'tool_search_call' && (version !== 'v41' || item.execution !== 'client')) unsupported('token_count_tool_unsupported');
      if (!item.call_id || resolved.has(item.call_id) || calls.some(call => call.id === item.call_id)) unsupported();
      let name = kind === 'tool_search_call' ? 'tool_search' : item.name;
      if (item.namespace) name = tools.find(tool=>tool.original_namespace===item.namespace&&tool.original_name===item.name)?.name ?? (version === 'v41' ? `${item.namespace}::${name}` : item.namespace.endsWith('_') || name.startsWith('_') ? item.namespace + name : `${item.namespace}__${name}`);
      calls.push({ id:item.call_id, name, arguments:kind === 'custom_tool_call' ? stringifyJson({input:item.input}) : typeof item.arguments === 'string' ? item.arguments : stringifyJson(item.arguments ?? {}) });
      continue;
    }
    if (['function_call_output','custom_tool_call_output','tool_search_output'].includes(kind)) {
      let resultContent: Prompt;
      if(kind==='tool_search_output') {
        const flat: RecordValue[]=[];
        const append=(tool:RecordValue,namespace?:RecordValue)=>{if(tool.type==='namespace'){for(const member of tool.tools ?? [])append(member,tool);return;}
          const value:RecordValue=tool.type==='function'?{type:'function',name:tool.name,description:tool.description ?? null,parameters:tool.parameters ?? null,strict:tool.strict ?? null}:{type:tool.type,name:tool.name};
          if(namespace)value.namespace={name:namespace.name,description:namespace.description ?? ''};flat.push(value);};
        for(const tool of item.tools ?? [])append(tool);
        resultContent=new Prompt().plain(compactRecipe(flat));
        const definitions=discoveries.get(item);if(definitions?.length)pendingDeclarations.push(definitions);
      } else resultContent=content(item.output ?? '',true);
      const output = {role:'tool' as const,content:resultContent,callId:item.call_id};
      if (!item.call_id) { flush(); messages.push(output); continue; }
      if (!calls.some(call => call.id === item.call_id) || outputs.has(item.call_id)) unsupported();
      const outputMessages:Message[]=[output], next=input[position+1];
      if(version==='v41'&&next?.role==='developer'&&Array.isArray(next.content)&&next.content.length===1&&next.content[0].type==='input_text'&&next.content[0].text?.startsWith('<image_resize_notice>')&&next.content[0].text?.endsWith('</image_resize_notice>')) {outputMessages.push({role:'system',content:new Prompt().plain(next.content[0].text)});consumed.add(next);}
      outputs.set(item.call_id,outputMessages);
      if (outputs.size === calls.length) flush();
      continue;
    }
    flush();
    if (kind === 'reasoning') {
      const text = (item.content ?? []).map((part: RecordValue) => part.text).join('\n');
      if (!text) continue;
      let last = messages.at(-1);
      if (last?.role !== 'assistant' || !last.content.empty()) { last = {role:'assistant',content:new Prompt()}; messages.push(last); }
      last.reasoning = last.reasoning ? `${last.reasoning}\n${text}` : text;
      continue;
    }
    if (kind !== 'message') unsupported();
    const role = item.role === 'developer' ? version === 'v41' ? 'system' : 'user' : item.role;
    if (!['system','user','assistant'].includes(role)) unsupported();
    const beforeImages = images.length;
    const value = content(item.content);
    if (role === 'assistant' && images.length !== beforeImages) unsupported();
    const previous = messages.at(-1);
    if (role === 'assistant' && previous?.role === 'assistant' && !previous.calls) {
      if (!value.empty()) { if (!previous.content.empty()) previous.content.plain('\n\n'); previous.content.append(value); }
    } else messages.push({role,content:value});
  }
  flush();
  if (!messages.length) unsupported();
  for (const message of messages) if (message.role === 'assistant') message.reasoning = thinking ? message.reasoning ?? '' : undefined;
  let format: RecordValue | undefined;
  if (body.text?.format?.type === 'json_object') format = {type:'json_object'};
  else if (body.text?.format?.type === 'json_schema') format = body.text.format.schema;
  else if (body.text?.format?.type && body.text.format.type !== 'text') unsupported();
  if(images.length){const firstUser=input.findIndex(item=>item.role==='user');if(firstUser<0||input.slice(0,firstUser).some(item=>item.role==='assistant'||['function_call','custom_tool_call'].includes(item.type)))unsupported();}
  return {messages,tools,thinking,effort,required,format,images};
}
