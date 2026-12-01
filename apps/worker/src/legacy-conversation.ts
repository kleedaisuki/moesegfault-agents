import type { Env } from './types.js';
import type { Value } from './provider.js';
import { financialDatabase, finishRun, reserveAccountResources, type ResourceReservation } from './billing.js';
import { stringifyJson } from './json.js';
import { encoder, HttpError } from './util.js';
import { pinnedHash } from './auxiliary.js';

interface Release { id: string; response_id: string; capacity_generation?: string; released?: boolean }
const prefix = 'legacy:conversation-release:';
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export function preparedLegacyConversation(run: Value): boolean {
  const binding = run.response?.conversation;
  return !binding || binding.prepared === true && identifier(binding.id)
    && identifier(run.response.id) && (binding.capacity_generation === undefined || typeof binding.capacity_generation === 'string' && /^[!-~]{1,128}$/.test(binding.capacity_generation));
}

export async function queueLegacyConversationRelease(storage: DurableObjectStorage, run: Value): Promise<void> {
  const binding = run.response?.conversation;
  if (!binding) return;
  if (!preparedLegacyConversation(run)) throw new HttpError(409, 'legacy_conversation_publication_pending');
  const key = `${prefix}${run.response.id}`;
  if (await storage.get<Release>(key)) return;
  await storage.put(key, {id:binding.id,response_id:run.response.id,...(binding.capacity_generation === undefined ? {} : {capacity_generation:binding.capacity_generation})});
}

async function cleanupFunding(env: Env, owner: string, response: string): Promise<ResourceReservation | undefined> {
  const id = `conv-response:${response}`;
  const row = await financialDatabase(env).prepare('SELECT session_id,state,idempotency_key,request_hash,CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=?')
    .bind(id, owner).first<{session_id:string|null;state:string;idempotency_key:string;request_hash:string;amount:string}>();
  if (!row) return reserveAccountResources(env, owner, id);
  if (row.session_id !== null || row.idempotency_key !== `maintenance:${id}` || row.request_hash !== `account:${encoder.encode(owner).length}:${owner}:${id}`) throw new HttpError(409, 'conversation_response_funding_conflict');
  if (row.state === 'settled') return;
  if (row.state !== 'reserved') throw new HttpError(409, 'conversation_response_funding_unavailable');
  return {id,owner,sessionId:null,runId:id,reservedMicrousd:row.amount};
}

export async function prepareLegacyConversationTerminal(env: Env, data: Value): Promise<boolean> {
  const run = data.run, response = run.response, binding = response.conversation;
  if (!binding || binding.prepared) return true;
  const output: Value[] = Array.isArray(response.output) ? response.output : response.output?.items ?? [];
  if (!identifier(binding.id) || !identifier(response.id) || !Number.isSafeInteger(binding.accepted_revision)
    || binding.accepted_revision < 0 || typeof binding.capacity_generation !== 'string' || !/^[!-~]{1,128}$/.test(binding.capacity_generation)
    || output.some(item => !['message','reasoning'].includes(item.type))) return false;
  const owner = data.record.owner_id, session = data.record.id;
  const actor = env.CONVERSATION_STATE.get(env.CONVERSATION_STATE.idFromName(`${owner}:${binding.id}`));
  const noappend = !run.terminal || response.cancel_requested;
  try {
    const lease = await financialDatabase(env).prepare('SELECT c.generation,c.session_id,c.state FROM conversation_response_capacity c JOIN response_routes r ON r.account_id=c.account_id AND r.id=c.response_id AND r.session_id=c.session_id WHERE c.account_id=? AND c.conversation_id=? AND c.response_id=?')
      .bind(owner, binding.id, response.id).first<{generation:string;session_id:string;state:string}>();
    if (!lease || lease.generation !== binding.capacity_generation || lease.session_id !== session
      || !['reserved','converted','released'].includes(lease.state)) return false;
    let funding: ResourceReservation | undefined;
    if (noappend) funding = await cleanupFunding(env, owner, response.id);
    else {
      if (!run.admitted) return false;
      const hold = await financialDatabase(env).prepare("SELECT CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id=? AND idempotency_key=? AND state='reserved'")
        .bind(run.id, owner, session, `run:${run.id}`).first<{amount:string}>();
      if (!hold) return false;
      funding = {id:run.id,owner,sessionId:session,runId:run.id,reservedMicrousd:hold.amount};
    }
    if (funding) {
      const fields: Value = {response_id:response.id,capacity_generation:binding.capacity_generation};
      if (!noappend) Object.assign(fields, {accepted_revision:binding.accepted_revision,session_id:session,agent_id:data.record.agent_id,pin_hash:await pinnedHash(data.record.pinned),defer_release:true,
        items:[...(response.input_items ?? []),...output],item_provenance:{},output_provenance:{source_session_id:session,response_id:response.id,...(data.native_context?.history?.provider_binding ? {provider_binding:data.native_context.history.provider_binding} : {})}});
      const request = (operation: string, reservation: ResourceReservation, body: Value): Promise<Response> => actor.fetch(`https://conversation/responses/${operation}`, {method:'POST',headers:{'Content-Type':'application/json','X-Agents-Owner':owner,'X-Agents-Resource-Reservation':stringifyJson(reservation)},body:stringifyJson(body)});
      const result = await request(noappend ? 'noappend' : 'commit', funding, fields);
      if (!result.ok) {
        const definite = result.status >= 400 && result.status < 500 && ![408,425,429].includes(result.status) && !result.headers.has('X-Agents-Conversation-Capacity-Status');
        if (noappend || !definite) throw new HttpError(result.status, 'legacy_conversation_publication_pending', await result.text());
        const cleanup = await cleanupFunding(env, owner, response.id);
        const released = cleanup ? await request('noappend', cleanup, {response_id:response.id,capacity_generation:binding.capacity_generation}) : undefined;
        if (released && !released.ok) throw new HttpError(released.status, 'legacy_conversation_publication_pending', await released.text());
        if (cleanup) await finishRun(env, cleanup);
        binding.publication_error = 'conversation_publication_rejected';
        run.terminal_error = binding.publication_error;
      }
      if (noappend) await finishRun(env, funding);
    }
    binding.prepared = true;
    data.conversation_releases ??= [];
    if (!data.conversation_releases.some((release: Value) => release.response_id === response.id)) data.conversation_releases.push({id:binding.id,response_id:response.id});
    return true;
  } catch (error) {
    console.error('legacy.conversation_publication_pending', {conversation_id:binding.id,response_id:response.id,error:String(error)});
    return false;
  }
}

export async function reconcileLegacyConversationReleases(env: Env, storage: DurableObjectStorage, data: Value): Promise<boolean> {
  for (const release of data.conversation_releases ?? []) {
    if (!identifier(release.id) || !identifier(release.response_id)) throw new HttpError(409, 'legacy_conversation_release_invalid');
    const key = `${prefix}${release.response_id}`;
    if (!await storage.get<Release>(key)) await storage.put(key, release);
  }
  const releases = await storage.list<Release>({prefix,limit:16});
  let pending = false;
  for (const [key,release] of releases) {
    if (data.run?.response?.id === release.response_id) { pending = true; continue; }
    try {
      const funding = await cleanupFunding(env, data.record.owner_id, release.response_id);
      if (funding && !release.released) {
        const actor = env.CONVERSATION_STATE.get(env.CONVERSATION_STATE.idFromName(`${data.record.owner_id}:${release.id}`));
        const response = await actor.fetch('https://conversation/responses/release', {method:'POST',headers:{'Content-Type':'application/json','X-Agents-Owner':data.record.owner_id,'X-Agents-Resource-Reservation':stringifyJson(funding)},body:stringifyJson({response_id:release.response_id,...(release.capacity_generation === undefined ? {} : {capacity_generation:release.capacity_generation})})});
        if (!response.ok) throw new HttpError(response.status, 'legacy_conversation_release_pending', await response.text());
        release.released = true;
        await storage.put(key, release);
      }
      if (funding) await finishRun(env, funding);
      await storage.delete(key);
      data.conversation_releases = (data.conversation_releases ?? []).filter((entry: Value) => entry.response_id !== release.response_id);
    } catch (error) {
      pending = true;
      console.error('legacy.conversation_release_pending', {conversation_id:release.id,response_id:release.response_id,error:String(error)});
    }
  }
  return pending || releases.size === 16 && (await storage.list({prefix,limit:1})).size > 0;
}
