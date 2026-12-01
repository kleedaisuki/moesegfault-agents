import type { ToolContext } from './tools.js';
import type { Value } from './provider.js';
import { registeredTools } from './tools.js';
import { HttpError, id } from './util.js';
import { validateClientRequest } from './client-tools.js';
import { reserveAccountResources, requireResource, recordResource, finishRun } from './billing.js';
import { prepareMcpReadOnly, mcpDefinitions, type McpSnapshot } from './tools/mcp.js';
import { bindSearch, searchDefinitions, type SearchBinding } from './tools/search.js';
import { prepareImageTool, imageDefinition, type ImageBinding } from './tools/image.js';
import { prepareCodeTool, codeDefinition } from './tools/code.js';
import { programmaticDefinitions, rewriteProgrammaticChoice } from './tools/programmatic.js';
import { renderDiscovery, rewriteDiscoveryChoice, type DiscoveryState } from './tools/discovery.js';
import { prepareFileSearchTool, fileSearchDefinitions, fileSearchChoice, type FileSearchBinding } from './tools/file-search.js';

export type ToolDescriptorContext=Pick<ToolContext,'env'|'owner'|'agent'>;
export interface ToolBindings {
  mcp?:McpSnapshot;
  search_binding?:SearchBinding;
  code_options?:Value;
  image_binding?:ImageBinding;
  discovery?:DiscoveryState;
  file_search_binding?:FileSearchBinding;
  runtime_profile?:'basic1g'|'standard4g';
}
function single(declarations:Value[],type:string):Value|undefined {
  const matches=declarations.filter(tool=>tool.type===type);
  if(matches.length>1)throw new HttpError(400,'duplicate_hosted_tool');
  return matches[0];
}
async function code(ctx:ToolDescriptorContext,declaration:Value):Promise<Awaited<ReturnType<typeof prepareCodeTool>>>{
  const container=declaration.container??'auto';
  const existing=typeof container==='string'?container!=='auto':container?.type==='existing';
  if(existing||ctx.agent.tool_services?.code_interpreter?.provider!=='workspace_daemon')return prepareCodeTool(ctx,declaration);
  const operation=id('code_capabilities'),hold=await reserveAccountResources(ctx.env,ctx.owner,operation);
  await requireResource(ctx.env,hold,'code.capabilities','worker','wall_ms');
  const started=Date.now();
  try{return await prepareCodeTool(ctx,declaration);}
  finally{await recordResource(ctx.env,hold,'code.capabilities','worker','wall_ms',Math.max(1,Date.now()-started));await finishRun(ctx.env,hold);}
}

export async function prepareReadOnlyToolBindings(ctx:ToolDescriptorContext,declarations:Value[]):Promise<ToolBindings>{
  if(!Array.isArray(declarations))throw new HttpError(400,'invalid_tool_declaration');
  validateClientRequest({tools:declarations});
  const image=single(declarations,'image_generation'),interpreter=single(declarations,'code_interpreter');
  const bindings:ToolBindings={mcp:await prepareMcpReadOnly(ctx.env,ctx.owner,ctx.agent,declarations),search_binding:bindSearch(ctx,declarations)};
  if(image)bindings.image_binding=await prepareImageTool(ctx,image);
  if(interpreter){const prepared=await code(ctx,interpreter);bindings.code_options=prepared.options;bindings.runtime_profile=prepared.runtime_profile;}
  bindings.file_search_binding=await prepareFileSearchTool(ctx,declarations);
  return bindings;
}

export function lowerToolDefinitions(ctx:ToolDescriptorContext,declarations:Value[],bindings:ToolBindings):Value[]{
  const programmatic=programmaticDefinitions(ctx,declarations,bindings.mcp);
  const lowered=bindings.discovery?renderDiscovery(bindings.discovery,programmatic):programmatic;
  return [...registeredTools(ctx.agent),...lowered.filter(tool=>!['mcp','code_interpreter','image_generation','file_search'].includes(tool.type)&&!tool.type.startsWith('web_search')),...mcpDefinitions(bindings.mcp??{servers:[]}),...searchDefinitions(bindings.search_binding),...(bindings.code_options?[codeDefinition]:[]),...(bindings.image_binding?[imageDefinition(bindings.image_binding)]:[]),...fileSearchDefinitions(bindings.file_search_binding)];
}

export function lowerToolChoice(choice:Value,bindings:ToolBindings):Value{
  if(!choice||typeof choice!=='object')return choice;
  if(choice.type==='allowed_tools')return {...choice,tools:choice.tools.map((tool:Value)=>lowerToolChoice(tool,bindings))};
  if(choice.type==='image_generation'&&bindings.image_binding)return {type:'function',name:bindings.image_binding.name};
  if(choice.type==='code_interpreter'&&bindings.code_options)return {type:'function',name:codeDefinition.name};
  if(choice.type?.startsWith('web_search')&&bindings.search_binding)return {type:'function',name:searchDefinitions(bindings.search_binding)[0]?.name};
  if(choice.type==='file_search'&&bindings.file_search_binding)return fileSearchChoice(choice,bindings.file_search_binding);
  if(choice.type==='mcp'){
    const server=bindings.mcp?.servers.find(server=>server.label===choice.server_label);
    const tools=(server?.tools??[]).filter(tool=>!choice.name||tool.name===choice.name).map(tool=>({type:'function',name:tool.alias}));
    return tools.length===1?tools[0]:{type:'allowed_tools',mode:'required',tools};
  }
  const programmatic=rewriteProgrammaticChoice(choice);
  return bindings.discovery?rewriteDiscoveryChoice(bindings.discovery,programmatic):programmatic;
}
