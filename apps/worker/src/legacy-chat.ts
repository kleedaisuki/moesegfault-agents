import type { Env } from './types.js';
import type { Value } from './provider.js';
import { cloneJson, stringifyJson } from './json.js';
import { readChunkJson, writeChunkJson } from './persistence.js';
import { prepareChatReceipt, chatReceiptValue, validChatRunId, writeChatReceipt, type ChatReceipt } from './chat-receipts.js';
import { reconcileLegacyTerminalFinance, type LegacyTerminalFinance } from './legacy-finance.js';
import { HttpError, sha256hex } from './util.js';

export interface LegacyChatTerminalAdoption extends LegacyTerminalFinance {
  version:1;
  source_hash:string;
  receipt:ChatReceipt;
  reply:Value;
  input_tokens:number;
  measured_messages:number;
}
const retryKey='legacy:chat-terminal-pending';

function completeToolGroups(journal:Value[],begin:number):boolean {
  const pending=new Set<string>();
  for(const entry of journal.slice(begin)) {
    for(const call of entry.role==='assistant'?entry.tool_calls??[]:[])pending.add(call.id);
    if(entry.role==='tool')pending.delete(entry.tool_call_id);
  }
  return pending.size===0;
}
function terminalAuthority(data:Value):boolean {
  const run=data.run;
  if(!run||!validChatRunId(run.id??'')||run.response_id||run.response||run.pending_completion||run.pending_compaction||run.compaction_in_flight)return false;
  if(data.pending?.length||data.pending_client_tools?.length||data.pending_general_tools?.length||data.record.pinned.workspace)return false;
  if(!Array.isArray(data.journal)||!Number.isSafeInteger(run.source_begin)||run.source_begin<0||run.source_begin>data.journal.length)return false;
  if(run.provider_in_flight&&!run.terminal_error)return false;
  return completeToolGroups(data.journal,run.source_begin);
}

export async function adoptLegacyChatTerminal(env:Env,storage:DurableObjectStorage,data:Value):Promise<LegacyChatTerminalAdoption|undefined> {
  if(!terminalAuthority(data))return undefined;
  const run=data.run,key=`legacy:chat-terminal-adoption:${run.id}`,sourceHash=await sha256hex(stringifyJson(run));
  let adoption=await readChunkJson<LegacyChatTerminalAdoption>(storage,key);
  if(adoption&&adoption.source_hash!==sourceHash)throw new HttpError(409,'legacy_chat_adoption_conflict');
  if(!adoption){
    let receipt=await readChunkJson<ChatReceipt>(storage,`chat:terminal:${run.id}`);
    if(!receipt){
      const result=run.terminal?.object==='chat.completion'&&run.terminal.id===run.id?{completion:run.terminal}:typeof run.terminal_error==='string'?{error:run.terminal_error}:undefined;
      if(!result)return undefined;
      receipt=prepareChatReceipt(run,result,data.journal,data.record.agent_id);
      if(!receipt)return undefined;
      await writeChatReceipt(storage,receipt);
    }
    const reply=chatReceiptValue(receipt,run.id,data.journal);
    adoption={version:1,source_hash:sourceHash,original_run:cloneJson(run),receipt:cloneJson(receipt),reply,input_tokens:data.input_tokens??0,measured_messages:data.measured_messages??data.messages?.length??0,resource_hold_retained:!!run.admitted,resource_settled:false,model_reservations_pending:false,accounting_error:null};
    await writeChunkJson(storage,key,adoption);
  }
  await reconcileLegacyTerminalFinance(env,data,adoption);
  await writeChunkJson(storage,key,adoption);
  if(adoption.resource_hold_retained||adoption.model_reservations_pending)await storage.put(retryKey,run.id);
  else if(await storage.get<string>(retryKey)===run.id)await storage.delete(retryKey);
  return adoption;
}

export async function reconcileLegacyChatTerminal(env:Env,storage:DurableObjectStorage,data:Value):Promise<LegacyChatTerminalAdoption|undefined> {
  const runId=await storage.get<string>(retryKey);
  if(!runId)return undefined;
  const key=`legacy:chat-terminal-adoption:${runId}`,adoption=await readChunkJson<LegacyChatTerminalAdoption>(storage,key);
  if(!adoption||adoption.original_run.id!==runId)throw new HttpError(409,'legacy_chat_adoption_missing');
  await reconcileLegacyTerminalFinance(env,data,adoption);
  await writeChunkJson(storage,key,adoption);
  if(!adoption.resource_hold_retained&&!adoption.model_reservations_pending)await storage.delete(retryKey);
  return adoption;
}

export async function prepareLegacyUnknownChatReceipt(storage:DurableObjectStorage,data:Value,code:'provider_outcome_unknown'|'compaction_outcome_unknown'):Promise<ChatReceipt|undefined> {
  const run=data.run;
  if(!run||run.response||run.response_id||!validChatRunId(run.id??'')||!Array.isArray(data.journal)||!Number.isSafeInteger(run.source_begin)||run.source_begin<0||run.source_begin>data.journal.length)return undefined;
  const retained=await readChunkJson<ChatReceipt>(storage,`chat:terminal:${run.id}`);
  if(retained){chatReceiptValue(retained,run.id,data.journal);return retained;}
  const receipt=prepareChatReceipt(run,{error:code},data.journal,data.record.agent_id);
  if(receipt)await writeChatReceipt(storage,receipt);
  return receipt;
}
