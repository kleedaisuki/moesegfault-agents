import { parseJson, stringifyJson, canonicalJson, cloneJson } from '../json.js';
import type { Env } from '../types.js';

export type JsonRecord = Record<string, any>;
export const registryVersion = '2026-10-25.1';
const object = (properties: JsonRecord = {}, required?: string[]): JsonRecord => ({ type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false });
const definitions: JsonRecord[] = [
  { name: 'time', description: 'Get the current UTC time and Unix timestamp in milliseconds.', parameters: object() },
  { name: 'bash', description: "Run bash in the session's persistent workspace. Commands are non-interactive.", parameters: object({ command: { type: 'string', minLength: 1, maxLength: 65536 }, timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 }, cwd: { type: 'string', description: 'Path relative to the workspace root.' } }, ['command']) },
  { name: 'workspace_commit', description: 'Persist the current workspace as an immutable version in your Space. Returns a version ID you can use to download or restore it later.', parameters: object({ name: { type: 'string', minLength: 1, maxLength: 100 } }) },
  { name: 'workspace_versions', description: 'List saved workspace versions across your Space, newest first. Versions are immutable and may be downloaded or restored.', parameters: object({ after: { type: 'string', description: 'Continue after this saved version ID.' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }) },
  { name: 'workspace_restore', description: 'Restore a saved workspace version from your Space into this workspace. The current workspace is saved first so your work is not lost.', parameters: object({ version_id: { type: 'string', minLength: 1, maxLength: 100 } }, ['version_id']) },
];
export function resolveTools(names: string[], workspace: boolean): JsonRecord[] {
  return [...new Set(names)].sort().map(name => {
    const found = definitions.find(tool => tool.name === name && (name === 'time' || workspace));
    if (!found) throw new Error('Unknown tool or bash requested without a workspace');
    return { ...found, version: registryVersion, execution: name === 'bash' ? 'workspace' : 'harness' };
  });
}
export function modelRegistry(env: Env): JsonRecord[] {
  const raw = env.MODEL_REGISTRY_JSON;
  const entries = raw ? parseJson<any>(String(raw)) : [{ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017', context_window: 1048576, max_output_tokens: 8192 }];
  if (!Array.isArray(entries) || !entries.length || entries.some(m => !m.model || !m.context_window || !m.max_output_tokens || m.max_output_tokens >= m.context_window)) throw new Error('Invalid MODEL_REGISTRY_JSON');
  return entries;
}
export async function normalizeModel(env: Env, owner: string, input: JsonRecord | undefined): Promise<JsonRecord> {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string' || !input.model || (input.provider != null && !['openrouter', 'open_router', 'deepseek', 'deep_seek', 'byok'].includes(input.provider)) || (input.protocol != null && !['openai', 'responses', 'anthropic'].includes(input.protocol)) || (input.context_window != null && (!Number.isInteger(input.context_window) || input.context_window < 1 || input.context_window > 4294967295)) || (input.max_output_tokens != null && (!Number.isInteger(input.max_output_tokens) || input.max_output_tokens < 0 || input.max_output_tokens > 4294967295)))) throw new Error('invalid model context or output budget');
  const model: JsonRecord = { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017', context_window: input?.provider === 'byok' ? 131072 : 1048576, max_output_tokens: 8192, ...input };
  if (model.max_output_tokens >= model.context_window) throw new Error('invalid model context or output budget');
  model.provider = ({ open_router: 'openrouter', deep_seek: 'deepseek' } as Record<string, string>)[model.provider] ?? model.provider;
  if (model.provider === 'byok') {
    const metadata = await env.DB.prepare('SELECT provider,protocol FROM provider_keys WHERE account_id=? AND id=?').bind(owner, model.credential_id ?? '').first<JsonRecord>();
    if (!metadata || typeof model.model !== 'string' || !model.model || new TextEncoder().encode(model.model).length > 1024 || model.model.trim() !== model.model || /\p{Cc}/u.test(model.model) || !Number.isInteger(model.context_window) || !Number.isInteger(model.max_output_tokens) || model.context_window < 1 || model.max_output_tokens < 1 || model.max_output_tokens >= model.context_window || (model.protocol && (model.protocol === 'anthropic') !== (metadata.protocol === 'anthropic'))) throw new Error('Model or provider credential is invalid');
    const legacy = ['openrouter', 'deepseek'].includes(metadata.provider) ? modelRegistry(env).find(m => m.provider === metadata.provider && m.model === model.model) : undefined;
    if (legacy) Object.assign(model, { context_window: legacy.context_window, max_output_tokens: legacy.max_output_tokens });
    return model;
  }
  const registered = modelRegistry(env).find(m => m.provider === model.provider && m.model === model.model);
  if (!registered || (model.protocol && !['openai', 'responses'].includes(model.protocol))) throw new Error('Model or provider credential is invalid');
  Object.assign(model, { context_window: registered.context_window, max_output_tokens: registered.max_output_tokens });
  delete model.credential_id;
  return model;
}
export async function accountLimits(env: Env, owner: string): Promise<{ max_agents: number; max_concurrent_sessions: number; max_concurrent_runs: number; plan: string }> {
  const rows = await env.DB.prepare("SELECT subscription_json FROM subscription_snapshots WHERE account_id=? AND product_id='agents'").bind(owner).all<{ subscription_json: string }>();
  const current = Math.floor(Date.now() / 1000);
  const active: JsonRecord[] = rows.results.flatMap(row => parseJson<any>(row.subscription_json)).filter((s: JsonRecord) => s.product_id === 'agents' && s.status === 'active' && s.current_period_start <= current && current < s.current_period_end);
  const tiers: [string, number, number, number][] = [['pro', 200, 100, 20], ['plus', 30, 15, 5], ['go', 10, 5, 2]];
  const [plan, max_agents, max_concurrent_sessions, max_concurrent_runs] = tiers.find(([tier]) => active.some(s => s.entitlements?.includes(`agents.tier.${tier}`))) ?? ['free', 2, 2, 1];
  return { plan, max_agents, max_concurrent_sessions, max_concurrent_runs };
}
export function platformModels(env: Env, models: JsonRecord[]): JsonRecord[] {
  let prices: Record<string, JsonRecord>;
  try { prices = parseJson<any>(env.MODEL_PRICING_JSON ?? '{}'); } catch { return []; }
  return models.filter(model => {
    const key = `${model.provider}/${model.model}`, price = prices[key];
    if (!price || typeof price.revision !== 'string' || !price.revision || ![price.input_microusd_per_million, price.cached_input_microusd_per_million, price.output_microusd_per_million].every(n => Number.isInteger(n) && n >= 0) || price.cached_input_microusd_per_million > price.input_microusd_per_million) return false;
    if (!price.schedule) return ['openrouter', 'deepseek'].includes(model.provider);
    const flash = ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-flash-vision-exp'].includes(key);
    const tuple = price.schedule === 'deepseek_flash_2026_10_25' && flash ? [300000, 6000, 1200000] : price.schedule === 'deepseek_pro_2026_10_25' && key === 'deepseek/deepseek-v4-pro' ? [1320000, 44000, 3960000] : [];
    return tuple.length === 3 && price.revision === 'deepseek-2026-10-25-cn2026-v1' && tuple[0] === price.input_microusd_per_million && tuple[1] === price.cached_input_microusd_per_million && tuple[2] === price.output_microusd_per_million;
  });
}
