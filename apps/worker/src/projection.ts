import { cloneJson } from './json.js';
import type { Value } from './provider.js';

function content(part: Value, include: ReadonlySet<string>): void {
  if (part.type === 'output_text' && !include.has('message.output_text.logprobs') && Object.hasOwn(part, 'logprobs')) part.logprobs = [];
  if (part.type === 'input_image' && !include.has('message.input_image.image_url')) delete part.image_url;
}
function item(value: Value, include: ReadonlySet<string>): void {
  if (value.type === 'reasoning' && !include.has('reasoning.encrypted_content')) delete value.encrypted_content;
  if (value.type === 'file_search_call' && !include.has('file_search_call.results')) delete value.results;
  if (value.type === 'code_interpreter_call' && !include.has('code_interpreter_call.outputs')) value.outputs = null;
  if (value.type === 'web_search_call') {
    if (!include.has('web_search_call.results')) delete value.results;
    if (!include.has('web_search_call.action.sources') && value.action) delete value.action.sources;
  }
  if (value.type === 'message') for (const part of value.content ?? []) content(part, include);
  if (value.type === 'computer_call_output' && !include.has('computer_call_output.output.image_url') && value.output) delete value.output.image_url;
}
export function projectItems(values: Value[], includes: readonly string[] = []): Value[] {
  const output = cloneJson(values), include = new Set(includes);
  for (const value of output) item(value, include);
  return output;
}
export function projectEvent(value: Value, includes: readonly string[] = []): Value {
  const event = cloneJson(value), include = new Set(includes);
  for (const output of event.response?.output ?? []) item(output, include);
  if (event.item) item(event.item, include);
  if (event.part) content(event.part, include);
  if (Object.hasOwn(event, 'logprobs') && !include.has('message.output_text.logprobs')) event.logprobs = [];
  return event;
}
