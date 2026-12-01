import { cloneJson } from './json.js';
import { HttpError } from './util.js';
import type { Model, Value } from './provider.js';
export { normalizeResponseControls, validateResponseControls } from './controls-validation.js';
export interface HarnessControlEffects { max_tool_calls?: boolean; truncation?: boolean; single_tool_call?: boolean }
export interface ControlTarget { base_url: string; protocol: string }
export { NATIVE_CONTROL_FIELDS } from './controls-fields.js';
function unavailable(field: string): never { throw new HttpError(400, 'unsupported_generation_option', `native provider does not honor ${field}; select a capable model/provider`); }
export function validateProviderInput(target: ControlTarget, input: Value[]): void {
  if (new URL(target.base_url).hostname !== 'api.deepseek.com') return;
  const explicit = input.some(item => ['content', 'output'].some(slot => Array.isArray(item[slot]) && item[slot].some((part: Value) => ['input_text', 'output_text', 'input_image', 'input_file'].includes(part.type) && part.prompt_cache_breakpoint != null)));
  if (explicit) throw new HttpError(400, 'native_cache_control_unsupported', 'This provider manages caching automatically and does not support explicit content cache breakpoints');
}
export function validateProviderControls(target: ControlTarget, request: Value, model: Model, effects: HarnessControlEffects = {}): void {
  const host = new URL(target.base_url).hostname, deepseek = host === 'api.deepseek.com', native = target.protocol === 'responses', nonthinking = request.reasoning?.effort === 'none';
  for (const [key, max] of [['temperature', target.protocol === 'anthropic' && !deepseek ? 1 : 2], ['top_p', 1]] as const) {
    if (request[key] != null && (typeof request[key] !== 'number' || !Number.isFinite(request[key]) || request[key] < 0 || request[key] > max)) unavailable(key);
  }
  if (native) {
    if (host === 'openrouter.ai') for (const field of ['moderation', 'access_programs', 'prompt_cache_retention', 'personality']) if (request[field] != null) unavailable(field);
    if (!deepseek) return;
    for (const field of ['prompt_cache_key', 'prompt_cache_options', 'prompt_cache_retention', 'safety_identifier', 'moderation', 'access_programs', 'personality']) if (request[field] != null) unavailable(field);
    if (request.service_tier != null && !['auto', 'default'].includes(request.service_tier)) unavailable('service_tier');
    if (request.max_tool_calls != null && !effects.max_tool_calls) unavailable('max_tool_calls (harness counter required)');
    if (request.parallel_tool_calls === false && !effects.single_tool_call) unavailable('parallel_tool_calls=false');
    if (request.truncation === 'auto' && !effects.truncation) unavailable('truncation=auto (harness context preparation required)');
    if (request.reasoning?.summary != null || request.reasoning?.generate_summary != null) unavailable('reasoning.summary');
  } else {
    // Legacy GenerationOptions never forwarded vendor-only fields or verbosity.
    // Retain that observed acceptance behavior; changing inference is not a rewrite.

    if (request.reasoning && Object.keys(request.reasoning).some(key => key !== 'effort')) unavailable('reasoning');
    if (target.protocol === 'anthropic' && !deepseek && request.reasoning != null) unavailable('reasoning overrides on Anthropic');
    if (target.protocol === 'anthropic' && request.text?.format?.type === 'json_object') unavailable('json_object on Anthropic');
    if (!deepseek) return;
    if (request.text?.format?.type === 'json_schema' || target.protocol === 'anthropic' && request.text?.format && request.text.format.type !== 'text') unavailable('output format');
    if (target.protocol === 'anthropic' && (request.parallel_tool_calls === false || (request.tools ?? []).some((tool: Value) => tool.strict === true || tool.function?.strict === true))) unavailable('strict or single-tool generation on DeepSeek Anthropic');
    if ((request.tool_choice === 'required' || request.tool_choice && typeof request.tool_choice === 'object') && !nonthinking) unavailable('forced tool selection in thinking mode');
  }
  if (request.temperature != null && !nonthinking) unavailable('temperature in thinking mode');
  if (request.top_p != null) {
    const supported = model.model.includes('flash') ? !nonthinking && request.top_p >= 0.95 : model.model.includes('pro') ? nonthinking : false;
    if (!supported) unavailable('top_p in the selected reasoning mode');
  }
  if (request.user != null && !/^[A-Za-z0-9_-]{1,512}$/.test(request.user)) unavailable('user must contain 1..512 ASCII letters, digits, underscores or hyphens');
}
export function prepareNativeControls(target: ControlTarget, body: Value, model: Model, effects: HarnessControlEffects = {}): Value {
  validateProviderControls(target, body, model, effects);
  if (target.protocol !== 'responses') return body;
  validateProviderInput(target, body.input ?? []);
  if (new URL(target.base_url).hostname !== 'api.deepseek.com') return body;
  const verbosity = body.text?.verbosity;
  if (verbosity != null) {
    const instructions: Record<string, string> = {
      low: 'Answer concisely. Prefer only the essential information needed to satisfy the request.',
      medium: 'Use a balanced level of detail, sufficient to explain the answer without unnecessary elaboration.',
      high: 'Provide a detailed and comprehensive answer, explaining the relevant reasoning and useful examples.',
    };
    if (!instructions[verbosity]) throw new HttpError(400, 'unsupported_generation_option', 'invalid native text.verbosity');
    body.text = cloneJson(body.text);
    body.input.push({ type: 'message', role: 'system', content: [{ type: 'input_text', text: instructions[verbosity] }] });
    delete body.text.verbosity;
  }
  for (const field of ['include', 'service_tier', 'parallel_tool_calls', 'max_tool_calls', 'truncation']) delete body[field];
  return body;
}
