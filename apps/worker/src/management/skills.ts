import { parseJson, stringifyJson, canonicalJson, cloneJson } from '../json.js';
import type { Env, Principal } from '../types.js';
import { HttpError, json, readJson, sha256hex, encoder } from '../util.js';
import type { JsonRecord } from './registry.js';
const validName = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,64}$/.test(value);
const validInstructions = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && encoder.encode(value).length <= 49152;
function deployment(env: Env): JsonRecord[] {
  const entries = parseJson<any>(String(env.SKILLS_REGISTRY_JSON ?? '[]'));
  const names = new Set<string>();
  if (!Array.isArray(entries) || entries.length > 50 || entries.some(s => !validName(s.name) || !validInstructions(s.instructions) || typeof s.version !== 'string' || !s.version || s.version.length > 128 || names.size === names.add(s.name).size)) throw new Error('invalid_deployment_skills');
  return entries;
}
export async function resolveSkills(env: Env, owner: string, names: string[]): Promise<JsonRecord[]> {
  if (names.length > 50 || names.some(name => !validName(name))) throw new HttpError(400, 'invalid_skill', 'A requested skill is invalid');
  const rows = await env.DB.prepare('SELECT v.name,v.version,v.instructions FROM skills s JOIN skill_versions v USING(account_id,name,version) WHERE s.account_id=? AND s.name IN (SELECT value FROM json_each(?)) ORDER BY s.name').bind(owner, stringifyJson(names)).all<JsonRecord>();
  const registry = new Map([...deployment(env), ...rows.results].map(s => [s.name, s]));
  return [...new Set(names)].sort().map(name => {
    const value = registry.get(name);
    if (!value) throw new HttpError(400, 'invalid_skill', 'A requested skill is unknown; check your skill registry');
    return value;
  });
}
export async function skills(req: Request, env: Env, principal: Principal, name?: string): Promise<Response> {
  if (principal.via_api_key) throw new HttpError(403, 'human_authentication_required', 'Sign in to manage skills');
  if (name !== undefined && !validName(name)) throw new HttpError(400, 'invalid_skill', 'Use 1-64 lowercase letters, digits, underscores or hyphens');
  const owner = principal.account_id;
  if (req.method === 'GET') {
    const rows = await env.DB.prepare('SELECT s.name,s.version,v.instructions FROM skills s JOIN skill_versions v USING(account_id,name,version) WHERE s.account_id=? ORDER BY s.name').bind(owner).all<JsonRecord>();
    const entries: JsonRecord[] = [...deployment(env).map(s => ({ ...s, source: 'deployment' })), ...rows.results.map(s => ({ ...s, source: 'account' }))];
    const registry = new Map<string, JsonRecord>(entries.map(s => [s.name, s]));
    if (!name) return json({ object: 'list', data: [...registry.values()].sort((a, b) => a.name.localeCompare(b.name)) });
    const value = registry.get(name);
    if (!value) throw new HttpError(404, 'skill_not_found', 'Skill not found');
    return json(value);
  }
  if (req.method === 'DELETE' && name) {
    const result = await env.DB.batch([env.DB.prepare('DELETE FROM skills WHERE account_id=? AND name=? RETURNING name').bind(owner, name), env.DB.prepare('DELETE FROM skill_versions WHERE account_id=? AND name=?').bind(owner, name)]);
    if (!result[0].results.length) throw new HttpError(404, 'skill_not_found', 'Account skill not found');
    return new Response(null, { status: 204 });
  }
  const create = req.method === 'POST' && !name;
  if (!create && !(req.method === 'PUT' && name)) throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  const input = await readJson<JsonRecord>(req, 65536);
  name = create ? input.name : name;
  if (!validName(name) || !validInstructions(input.instructions) || Object.keys(input).some(key => !['instructions', ...(create ? ['name'] : [])].includes(key))) throw new HttpError(400, 'invalid_skill', 'Supply only name (create) and instructions; instructions must contain 1-49152 UTF-8 bytes');
  const exists = await env.DB.prepare('SELECT name FROM skills WHERE account_id=? AND name=?').bind(owner, name).first();
  if (create && exists) throw new HttpError(409, 'skill_exists', 'Skill already exists; use PUT to update');
  if (!create && !exists) throw new HttpError(404, 'skill_not_found', 'Account skill not found');
  const version = await sha256hex(`magents.skill.v1\0${name}\0${input.instructions}`);
  const time = Date.now();
  const insert = env.DB.prepare('INSERT OR IGNORE INTO skill_versions(account_id,name,version,instructions,created_at_ms) SELECT ?1,?2,?3,?4,?5 WHERE ?6=1 OR EXISTS(SELECT 1 FROM skills WHERE account_id=?1 AND name=?2)').bind(owner, name, version, input.instructions, time, create ? 1 : 0);
  const head = env.DB.prepare(create ? 'INSERT INTO skills(account_id,name,version,created_at_ms,updated_at_ms) VALUES(?1,?2,?3,?4,?4) RETURNING name' : 'UPDATE skills SET version=?3,updated_at_ms=?4 WHERE account_id=?1 AND name=?2 RETURNING name').bind(owner, name, version, time);
  const prune = env.DB.prepare('DELETE FROM skill_versions WHERE account_id=?1 AND name=?2 AND version != (SELECT version FROM skills WHERE account_id=?1 AND name=?2)').bind(owner, name);
  try {
    const results = await env.DB.batch([insert, head, prune]);
    if (!results[1].results.length) throw new HttpError(404, 'skill_not_found', 'Account skill not found');
  } catch (error) {
    if (String(error).includes('skill_limit')) throw new HttpError(409, 'skill_limit', 'At most 50 account skills are allowed');
    if (create && String(error).includes('UNIQUE constraint failed: skills')) throw new HttpError(409, 'skill_exists', 'Skill already exists; use PUT to update');
    throw error;
  }
  return json({ name, version, instructions: input.instructions, source: 'account' }, create ? 201 : 200);
}
