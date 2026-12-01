import type { Env, Principal } from './types.js';
import { files } from './storage/files.js';
import { conversations } from './storage/conversations.js';
import { vectors, FileIngest,pausedVectorControl } from './storage/vectors.js';
import { reserveAccountResources,requireResource,recordResource,finishRun,meteredDatabase } from './billing.js';
import { workspaceVersions } from './storage/workspace-versions.js';
import { codeContexts } from './storage/code-contexts.js';
export { ConversationState } from './storage/conversations.js';
export { FileIngest };
export async function storage(req: Request, env: Env, principal: Principal, ctx: ExecutionContext): Promise<Response | undefined> {
  const path=new URL(req.url).pathname;
  if(!/^\/v1\/(?:space(?:\/|$)|files(?:\/|$)|conversations(?:\/|$)|vector_stores(?:\/|$)|containers(?:\/|$))/.test(path))return undefined;
  const plain=await workspaceVersions(req,env,principal.account_id)??await files(req,env,principal.account_id);if(plain)return plain;
  const paused=await pausedVectorControl(req,env,principal.account_id);if(paused)return paused;
  const resources=await reserveAccountResources(env,principal.account_id,`storage-http:${crypto.randomUUID()}`),started=Date.now();
  await requireResource(env,resources,'request.wall','worker','wall_ms');
  const scoped={...env,DB:meteredDatabase(env,resources,'storage.http'),STORAGE_RESOURCE_RESERVATION:resources};
  try{return await conversations(req,scoped,principal.account_id)??await vectors(req,scoped,principal.account_id,ctx)??await codeContexts(req,scoped,principal.account_id);}
  finally{try{await recordResource(env,resources,'request.wall','worker','wall_ms',Date.now()-started);await finishRun(env,resources);}catch(error){console.error('storage.resource_reconciliation_deferred',{operation_id:resources.id,error:String(error)});}}
}

export { storageMaintenance } from "./storage/maintenance.js";
