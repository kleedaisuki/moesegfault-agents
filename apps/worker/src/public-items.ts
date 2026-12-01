import { copyNumberSources } from './json.js';
import type { Value } from './provider.js';
import { HttpError } from './util.js';

const parts = new Map<string, readonly string[]>([
  ['output_text', ['type', 'text']], ['refusal', ['type', 'refusal']], ['summary_text', ['type', 'text']],
]);
const annotations = new Map<string, readonly string[]>([
  ['url_citation', ['type', 'start_index', 'end_index', 'url', 'title']],
  ['file_citation', ['type', 'file_id', 'filename', 'index']],
  ['container_file_citation', ['type', 'container_id', 'file_id', 'filename', 'start_index', 'end_index']],
  ['file_path', ['type', 'file_id', 'index']],
]);
const itemFields = new Map<string, readonly string[]>([
  ['message', ['id', 'type', 'status', 'role', 'phase']],
  ['reasoning', ['id', 'type', 'status']],
  ['function_call', ['id', 'type', 'status', 'call_id', 'name', 'namespace', 'arguments', 'async']],
  ['custom_tool_call', ['id', 'type', 'status', 'call_id', 'name', 'namespace', 'input', 'async']],
]);

function fields(value: Value, names: readonly string[]): Value {
  if (value == null || typeof value !== 'object') return {};
  const result = Object.fromEntries(names.filter(name => Object.hasOwn(value, name)).map(name => [name, value[name]]));
  copyNumberSources(value, result);
  return result;
}

export function canonicalProviderAnnotation(value: Value): Value | undefined {
  const schema = annotations.get(value?.type);
  return schema ? fields(value, schema) : undefined;
}

export function canonicalProviderLogprobs(value: Value): Value[] {
  const keys = ['token', 'logprob', 'bytes'];
  return Array.isArray(value) ? value.map(raw => {
    const token = fields(raw, keys);
    if (Array.isArray(raw?.top_logprobs)) token.top_logprobs = raw.top_logprobs.map((top: Value) => fields(top, keys));
    return token;
  }) : [];
}

export function canonicalProviderPart(value: Value): Value | undefined {
  const schema = parts.get(value?.type);
  if (!schema) return undefined;
  const part = fields(value, schema);
  if (value.type === 'output_text') {
    if (Array.isArray(value.annotations)) part.annotations = value.annotations.map(canonicalProviderAnnotation).filter((item: Value) => item !== undefined);
    if (Object.hasOwn(value, 'logprobs')) part.logprobs = canonicalProviderLogprobs(value.logprobs);
  }
  return part;
}

export function canonicalProviderItem(value: Value, publicId?: string): Value | undefined {
  const schema = itemFields.get(value?.type);
  if (!schema) return undefined;
  const id = publicId ?? value.id;
  if (typeof id !== 'string' || !id) throw new HttpError(502, 'invalid_native_output');
  const item = fields(value, schema);
  item.id = id;
  if ((value.type === 'function_call' || value.type === 'custom_tool_call') && Object.hasOwn(value, 'caller')) item.caller = fields(value.caller, ['type', 'caller_id']);
  if (value.type === 'message' && Array.isArray(value.content)) item.content = value.content.map(canonicalProviderPart).filter((part: Value) => part !== undefined);
  if (Array.isArray(value.summary)) item.summary = value.summary.map(canonicalProviderPart).filter((part: Value) => part !== undefined);
  return item;
}
