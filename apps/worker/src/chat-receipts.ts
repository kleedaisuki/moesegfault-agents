import type { Value } from './provider.js';
import { canonicalJson, cloneJson, copyNumberSources, numberSource, stringifyJson } from './json.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import { HttpError, encoder, json } from './util.js';

export interface ChatReceipt {
  version:1;
  run_id:string;
  source_begin:number;
  source_end:number;
  final_message:number|null;
  completion:Value|null;
  error:string|null;
  terminal:Value;
}
export type ChatResult={completion:Value}|{error:string};
export interface ChatReply {status:number;body:Value}
const prefix='chat:terminal:';
const fields=new Set(['version','run_id','source_begin','source_end','final_message','completion','error','terminal']);
const object=(value:unknown):value is Value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const index=(value:unknown):value is number=>Number.isSafeInteger(value)&&(value as number)>=0;
function unavailable():never {throw new HttpError(404,'chat_observation_unavailable','Chat run is unavailable');}
export function validChatRunId(id:string):boolean {return /^run_[0-9a-fA-F]{32}$/.test(id);}
export function chatStreamQuery(query:string|null|undefined):boolean|undefined {return query==null?false:query==='stream=true'?true:undefined;}

// Match the portable Message serializer, not provider-native storage annotations.
export function chatMessageValue(message:Value):Value {
  const value=cloneJson(message);
  if(Array.isArray(value.tool_calls)&&!value.tool_calls.length)delete value.tool_calls;
  if(value.tool_call_id==null)delete value.tool_call_id;
  return value;
}
function select(value:Value,omit:string):Value {
  const result=Object.fromEntries(Object.entries(value).filter(([key])=>key!==omit));
  copyNumberSources(value,result);
  return result;
}
export function chatTerminalFrame(runId:string,result:ChatResult,model:string,usage:Value):Value {
  if('error'in result)return {error:{code:result.error,message:'Agent run failed; inspect session diagnostics'}};
  const completion=result.completion;
  const source=numberSource(completion,'created')??String(completion.created),valid=/^[0-9]+$/.test(source)&&BigInt(source)<=18446744073709551615n;
  const terminal={id:runId,object:'chat.completion.chunk',created:valid?completion.created:0,model,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:usage.prompt_tokens??0,completion_tokens:usage.completion_tokens??0,total_tokens:usage.total_tokens??0,prompt_tokens_details:{cached_tokens:usage.cached_tokens??0}}};
  copyNumberSources(completion,terminal);
  return terminal;
}
export function prepareChatReceipt(run:Value,result:ChatResult,journal:Value[],model:string):ChatReceipt|undefined {
  if(run.source_begin==null||run.response!=null)return undefined;
  const begin=run.source_begin;
  if(!index(begin)||begin>journal.length)return unavailable();
  let completion:Value|null=null,finalMessage:number|null=null,error:string|null=null;
  if('completion'in result){
    const value=result.completion,message=value?.choices?.[0]?.message;
    if(!object(value)||!object(message)||!Array.isArray(value.choices)||value.choices.length!==1)return unavailable();
    for(let i=journal.length-1;i>=begin;i--)if(journal[i]?.role==='assistant'){finalMessage=i;break;}
    if(finalMessage==null||canonicalJson(chatMessageValue(journal[finalMessage]!))!==canonicalJson(message)||value.id!==run.id)return unavailable();
    completion=select(value,'choices');completion.choices=[select(value.choices[0],'message')];
  }else{
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(result.error))return undefined;
    error=result.error;
  }
  return {version:1,run_id:run.id,source_begin:begin,source_end:journal.length,final_message:finalMessage,completion,error,terminal:chatTerminalFrame(run.id,result,model,run.total??{})};
}
export function chatReceiptValue(receipt:ChatReceipt,id:string,journal:Value[]):Value {
  if(!object(receipt)||Object.keys(receipt).some(key=>!fields.has(key))||receipt.version!==1||receipt.run_id!==id||!index(receipt.source_begin)||!index(receipt.source_end)||receipt.source_begin>receipt.source_end||receipt.source_end>journal.length)return unavailable();
  if(receipt.error!=null){
    if(typeof receipt.error!=='string'||receipt.completion!=null||receipt.final_message!=null||receipt.terminal?.error?.code!==receipt.error)return unavailable();
    return {run_id:id,status:'failed',text:'',completion:null,terminal:cloneJson(receipt.terminal)};
  }
  const final=receipt.final_message;
  if(!index(final)||final<receipt.source_begin||final>=receipt.source_end||journal[final]?.role!=='assistant')return unavailable();
  const completion=cloneJson(receipt.completion);
  if(!object(completion)||completion.id!==id||receipt.terminal?.id!==id||receipt.terminal?.choices?.[0]?.finish_reason!=='stop'||!object(receipt.terminal?.usage)||!Array.isArray(completion.choices)||completion.choices.length!==1||!object(completion.choices[0])||Object.hasOwn(completion.choices[0],'message'))return unavailable();
  completion.choices[0].message=chatMessageValue(journal[final]);
  let text='';
  for(const entry of journal.slice(receipt.source_begin,receipt.source_end)){
    if(entry.role!=='assistant'||entry.content==null)continue;
    if(typeof entry.content!=='string')return unavailable();
    text+=entry.content;
  }
  return {run_id:id,status:'completed',text,completion,terminal:cloneJson(receipt.terminal)};
}
export async function writeChatReceipt(storage:DurableObjectStorage,receipt:ChatReceipt):Promise<void> {await writeChunkJson(storage,`${prefix}${receipt.run_id}`,receipt);}
export async function readChatReceipt(storage:DurableObjectStorage,id:string,journal:Value[],activeRun?:Value):Promise<Value> {
  if(!validChatRunId(id)||activeRun?.id===id)return unavailable();
  let receipt:ChatReceipt|undefined;
  try{receipt=await readChunkJson<ChatReceipt>(storage,`${prefix}${id}`);}
  catch(error){if(error instanceof SyntaxError)return unavailable();throw error;}
  return receipt?chatReceiptValue(receipt,id,journal):unavailable();
}
export function chatFollowerReply(id:string,receipt:ChatReceipt|undefined,journal:Value[]):ChatReply {
  try{return {status:200,body:receipt?chatReceiptValue(receipt,id,journal):unavailable()};}
  catch{return {status:404,body:{error:{message:'Chat run is unavailable',type:'agents_error',code:'chat_observation_unavailable'}}};}
}
export function encodeChatTerminal(status:number,body:Value):Uint8Array|undefined {
  if(!(status===200||(status>=400&&status<600))||!object(body))return undefined;
  const wire=stringifyJson({status,body});
  if(encoder.encode(wire).length>32*1024*1024)return undefined;
  return encoder.encode(`event: agents.json\ndata: ${wire}\n\ndata: [DONE]\n\n`);
}
interface Follower {id:string;controller:ReadableStreamDefaultController<Uint8Array>;timer:ReturnType<typeof setInterval>}
export class ChatTerminalFollowers {
  private readonly followers=new Set<Follower>();
  has(id:string):boolean {return [...this.followers].some(follower=>follower.id===id);}
  subscribe(id:string):Response {
    if(this.followers.size>=32||[...this.followers].filter(follower=>follower.id===id).length>=8)return json({error:{message:'Too many active terminal observers',type:'agents_error',code:'observer_limit'}},429);
    let follower:Follower;
    const body=new ReadableStream<Uint8Array>({start:controller=>{
      const timer=setInterval(()=>{try{controller.enqueue(encoder.encode(': keepalive\n\n'));}catch{this.remove(follower);}},15000);
      follower={id,controller,timer};this.followers.add(follower);
    },cancel:()=>this.remove(follower)});
    return new Response(body,{headers:{'x-agents-internal-observer':'chat','Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform'}});
  }
  private remove(follower:Follower):void {clearInterval(follower.timer);this.followers.delete(follower);}
  // The caller serializes snapshot/register and invokes this only after its canonical commit.
  publishCommitted(id:string,receipt:ChatReceipt|undefined,journal:Value[]):void {
    if(!this.has(id))return;
    const reply=chatFollowerReply(id,receipt,journal),frame=encodeChatTerminal(reply.status,reply.body);
    for(const follower of this.followers){
      if(follower.id!==id)continue;
      this.remove(follower);
      try{if(frame)follower.controller.enqueue(frame);follower.controller.close();}catch{}
    }
  }
}
