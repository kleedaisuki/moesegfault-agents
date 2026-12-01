import { parseJson,stringifyJson,cloneJson,canonicalJson } from '../json.js';
import type { Env } from '../types.js';
import { fail, json, type Json } from './common.js';
export async function codeContexts(req: Request, env: Env, owner: string): Promise<Response | undefined> {
  const match = /^\/v1\/containers\/([^/]+)$/.exec(new URL(req.url).pathname);
  if (!match) return undefined;
  if (!['GET', 'DELETE'].includes(req.method)) return fail(405, 'method_not_allowed', 'Use GET or DELETE for a code container');
  const allocation = await env.DB.prepare('SELECT * FROM code_contexts WHERE account_id=? AND container_id=?').bind(owner, match[1]!).first<Json>();
  if (!allocation || (req.method === 'GET' && allocation.state === 'deleted')) return fail(404, 'not_found', 'Code container not found');
  if (allocation.allocation_released_at_ms !== null || (req.method === 'GET' && allocation.state !== 'ready')) {
    if (req.method === 'DELETE') {
      await env.DB.prepare("UPDATE code_contexts SET state='deleted',ended_at_ms=COALESCE(ended_at_ms,?) WHERE allocation_id=? AND account_id=?").bind(Date.now(), allocation.allocation_id, owner).run();
      return new Response(null, { status: 204 });
    }
    return json({ id: allocation.container_id, object: 'container', name: 'Code Interpreter', created_at: Math.floor(allocation.created_at_ms / 1000), last_active_at: Math.floor(allocation.last_used_at_ms / 1000), status: 'expired', memory_limit: allocation.memory_limit ?? (allocation.source_profile === 'basic1g' ? '1g' : '4g'), expires_after: { anchor: 'last_active_at', minutes: 20 }, agents_cleanup_status: allocation.allocation_released_at_ms === null ? 'pending' : 'complete' });
  }
  const ns = allocation.source_profile === 'standard4g' ? env.SESSION_4G : env.SESSIONS;
  return ns.get(ns.idFromName(`${owner}:${allocation.source_session_id}`)).fetch(`https://code.internal/code-resources/${req.method === 'DELETE' ? 'delete' : 'inspect'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Agents-Code-Owner': owner }, body: stringifyJson({ allocation_id: allocation.allocation_id, container_id: match[1] }) });
}
