import { cloneJson, numberSource } from './json.js';
import { HttpError, encoder } from './util.js';
import type { Value } from './provider.js';
import { PUBLIC_FIELDS } from './controls-fields.js';
const INCLUDES = ['file_search_call.results', 'web_search_call.results', 'web_search_call.action.sources', 'message.input_image.image_url', 'computer_call_output.output.image_url', 'code_interpreter_call.outputs', 'reasoning.encrypted_content', 'message.output_text.logprobs'];
function bad(message: string): never { throw new HttpError(400, 'invalid_request_error', message); }
const object = (value: Value): boolean => value !== null && typeof value === 'object' && !Array.isArray(value);
function keys(value: Value, allowed: readonly string[], label: string): void {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) bad(`${label} contains an unsupported field`);
}
function text(value: Value, limit: number, label: string): void {
  if (typeof value !== 'string' || encoder.encode(value).length > limit || value.includes('\0')) bad(`${label} exceeds its text limit or contains NUL`);
}
function identifier(value: Value, label: string): void { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) bad(`${label} must be an opaque identifier`); }
function choice(value: Value, key: string, allowed: readonly string[]): void { if (value[key] != null && !allowed.includes(value[key])) bad(`Invalid ${key}`); }
function unsigned(value: Value, key: string, max: bigint): void {
  if (value[key] == null) return;
  const source = numberSource(value, key);
  if (source !== undefined) { if (!/^\d+$/.test(source) || BigInt(source) > max) bad(`Invalid ${key}`); return; }
  if (typeof value[key] !== 'number' || !Number.isInteger(value[key]) || value[key] < 0 || value[key] > Number(max)) bad(`Invalid ${key}`);
}
export function normalizeResponseControls(value: Value): Value {
  const request = cloneJson(value);
  if (!object(request)) return request;
  if (request.stream == null) request.stream = false;
  if (request.background == null) request.background = false;
  if (request.store == null) request.store = true;
  if (request.tools == null) request.tools = [];
  if (request.include == null) request.include = [];
  return request;
}
function reasoning(value: Value): void {
  keys(value, ['context', 'effort', 'generate_summary', 'mode', 'summary'], 'reasoning');
  choice(value, 'context', ['auto', 'current_turn', 'all_turns']); choice(value, 'effort', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  choice(value, 'summary', ['auto', 'concise', 'detailed']); choice(value, 'generate_summary', ['auto', 'concise', 'detailed']);
  if (value.mode != null) text(value.mode, 128, 'reasoning.mode');
  if (value.summary != null && value.generate_summary != null) bad('Use reasoning.summary or generate_summary, not both');
}
function context(value: Value): void {
  if (!Array.isArray(value) || value.length > 16) bad('context_management must be a bounded array');
  for (const entry of value) {
    keys(entry, ['type', 'compact_threshold'], 'context_management entry'); if (entry.type !== 'compaction') bad('Unknown context-management operation');
    unsigned(entry, 'compact_threshold', 18446744073709551615n); if (entry.compact_threshold === 0) bad('compact_threshold must be a positive integer');
  }
}
function cache(value: Value): void {
  keys(value, ['comparison_response_id', 'mode', 'prewarm', 'ttl'], 'prompt_cache_options'); choice(value, 'mode', ['implicit', 'explicit']); choice(value, 'ttl', ['30m']);
  if (value.prewarm != null && typeof value.prewarm !== 'boolean') bad('prewarm must be boolean');
  if (value.comparison_response_id != null) identifier(value.comparison_response_id, 'comparison_response_id');
}
function prompt(value: Value): void {
  keys(value, ['id', 'version', 'variables'], 'prompt'); identifier(value.id, 'prompt ID'); if (value.version != null) text(value.version, 128, 'prompt version');
  if (value.variables == null) return;
  if (!object(value.variables) || Object.keys(value.variables).length > 128) bad('prompt variables must be a bounded map');
  for (const [name, item] of Object.entries(value.variables)) {
    if (!name) bad('Prompt variable names must not be empty'); text(name, 128, 'prompt variable name');
    if (typeof item === 'string') text(item, 256 * 1024, 'prompt variable'); else if (!['input_text', 'input_image', 'input_file'].includes((item as Value)?.type)) bad('Invalid prompt variable content');
  }
}
function moderation(value: Value): void {
  keys(value, ['model', 'policy'], 'moderation'); text(value.model, 128, 'moderation model'); if (value.policy == null) return;
  keys(value.policy, ['input', 'output'], 'moderation policy');
  for (const name of ['input', 'output']) if (value.policy[name] != null) {
    const entry = value.policy[name]; keys(entry, ['mode'], 'moderation policy entry'); if (!Object.hasOwn(entry, 'mode')) bad('moderation policy mode is required'); choice(entry, 'mode', ['score', 'block']);
  }
}
function textFormat(value: Value): void {
  keys(value, ['format', 'verbosity'], 'text'); choice(value, 'verbosity', ['low', 'medium', 'high']); if (!Object.hasOwn(value, 'format')) return;
  const format = value.format; if (!object(format)) bad('text.format.type is required');
  if (['text', 'json_object'].includes(format.type)) { keys(format, ['type'], 'text.format'); return; }
  if (format.type !== 'json_schema') bad('Unsupported text.format.type');
  keys(format, ['type', 'name', 'description', 'schema', 'strict'], 'text.format'); identifier(format.name, 'JSON schema format name');
  if (encoder.encode(format.name).length > 64 || !object(format.schema)) bad('JSON schema format requires a name of at most 64 bytes and an object schema');
  if (Object.hasOwn(format, 'strict') && typeof format.strict !== 'boolean') bad('JSON schema strict must be a boolean');
  if (Object.hasOwn(format, 'description') && typeof format.description !== 'string') bad('JSON schema description must be a string');
}
export function validateResponseControls(request: Value): void {
  keys(request, PUBLIC_FIELDS, 'Request');
  if (request.model != null && request.model !== '') identifier(request.model, 'model'); if (request.previous_response_id != null) identifier(request.previous_response_id, 'previous_response_id');
  if (request.instructions != null) text(request.instructions, 64 * 1024, 'instructions');
  for (const key of ['stream', 'background', 'store', 'parallel_tool_calls']) if (request[key] != null && typeof request[key] !== 'boolean') bad(`${key} must be boolean`);
  for (const key of ['max_output_tokens', 'max_tool_calls']) unsigned(request, key, 4294967295n);
  if (request.max_output_tokens === 0) bad('max_output_tokens must be positive'); unsigned(request, 'top_logprobs', 20n);
  for (const [key, max] of [['temperature', 2], ['top_p', 1]] as const) if (request[key] != null && (typeof request[key] !== 'number' || !Number.isFinite(request[key]) || request[key] < 0 || request[key] > max)) bad(`${key} must be between 0 and ${max}`);
  if (request.metadata !== undefined && (!object(request.metadata) || Object.keys(request.metadata).length > 16 || Object.entries(request.metadata).some(([key, value]) => [...key].length > 64 || typeof value !== 'string' || [...value].length > 512))) bad('metadata supports at most 16 keys of 64 characters and values of 512 characters');
  choice(request, 'truncation', ['auto', 'disabled']); choice(request, 'service_tier', ['auto', 'default', 'flex', 'scale', 'priority', 'fast', 'ultrafast']); choice(request, 'prompt_cache_retention', ['in_memory', '24h']);
  if (request.include != null && (!Array.isArray(request.include) || request.include.some((item: Value) => !INCLUDES.includes(item)))) bad('Unknown Responses include projection');
  for (const [key, limit] of [['safety_identifier', 128], ['prompt_cache_key', 512], ['user', 512]] as const) if (request[key] != null) text(request[key], limit, key);
  if (request.conversation != null) { if (request.previous_response_id != null) bad('conversation and previous_response_id cannot be combined'); if (object(request.conversation)) keys(request.conversation, ['id'], 'conversation'); identifier(typeof request.conversation === 'string' ? request.conversation : request.conversation?.id, 'conversation ID'); }
  if (request.reasoning != null) reasoning(request.reasoning); if (request.context_management != null) context(request.context_management); if (request.prompt_cache_options != null) cache(request.prompt_cache_options); if (request.prompt != null) prompt(request.prompt); if (request.moderation != null) moderation(request.moderation);
  if (request.access_programs != null) { keys(request.access_programs, ['cyber'], 'access_programs'); choice(request.access_programs, 'cyber', ['standard', 'daybreak_blue', 'daybreak_red']); }
  if (request.background && request.store === false) bad('background requires store=true so the result can be recovered');
  if (request.stream_options != null) { keys(request.stream_options, ['include_obfuscation'], 'stream_options'); if (!request.stream) bad('stream_options requires stream=true'); if (Object.hasOwn(request.stream_options, 'include_obfuscation') && typeof request.stream_options.include_obfuscation !== 'boolean') bad('include_obfuscation must be a boolean'); }
  if (request.text != null) textFormat(request.text);
}
