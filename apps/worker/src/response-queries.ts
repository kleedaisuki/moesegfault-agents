import { HttpError } from './util.js';

const includes = new Set([
  'file_search_call.results', 'web_search_call.results', 'web_search_call.action.sources',
  'message.input_image.image_url', 'computer_call_output.output.image_url', 'code_interpreter_call.outputs',
  'reasoning.encrypted_content', 'message.output_text.logprobs',
]);

function invalid(message: string): never { throw new HttpError(400, 'invalid_request_error', message); }

function boolean(value: string): boolean {
  if (value !== 'true' && value !== 'false') invalid('Responses query boolean must be true or false');
  return value === 'true';
}

const maxCursor = 18446744073709551615n;
const maxSequence = BigInt(Number.MAX_SAFE_INTEGER);
function sequence(value: string): number {
  if (!/^\d+$/.test(value)) invalid('Invalid response event cursor');
  const parsed = BigInt(value);
  if (parsed > maxCursor) invalid('Invalid response event cursor');
  return parsed > maxSequence ? Number.MAX_SAFE_INTEGER : Number(parsed);
}

export function responseRetrieval(search: URLSearchParams, events: boolean): { stream: boolean; after: number; include: string[]; obfuscation: boolean } {
  const seen = new Set<string>(), include = new Set<string>();
  let stream = events, after = -1, obfuscation = true;
  for (const [key, value] of search) {
    if (key === 'include' || key === 'include[]') {
      if (!includes.has(value)) invalid('Unknown Responses include projection');
      include.add(value);
      continue;
    }
    if (seen.has(key)) invalid('Repeated Responses query parameter');
    seen.add(key);
    if (key === 'stream' && !events) stream = boolean(value);
    else if (key === (events ? 'after' : 'starting_after')) after = sequence(value);
    else if (key === 'include_obfuscation') obfuscation = boolean(value);
    else invalid('Unsupported Responses query parameter');
  }
  if (after >= 0 && !stream) invalid('starting_after requires stream=true');
  return { stream, after, include: [...include], obfuscation };
}

export function responseInputPage(search: URLSearchParams): { order: 'asc' | 'desc'; limit: number; after?: string; before?: string } {
  const seen = new Set<string>();
  let order: 'asc' | 'desc' = 'desc', limit = 20, after: string | undefined, before: string | undefined;
  for (const [key, value] of search) {
    if (seen.has(key)) invalid('Repeated input-items query parameter');
    seen.add(key);
    if (key === 'after' || key === 'before') {
      if (!/^[\w-]{1,128}$/.test(value)) invalid('Invalid input-items pagination parameter');
      if (key === 'after') after = value; else before = value;
    } else if (key === 'order' && (value === 'asc' || value === 'desc')) order = value;
    else if (key === 'limit' && /^\+?\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) limit = Number(value);
    else invalid('Invalid input-items pagination parameter');
  }
  if (after && before) invalid('Use one input-items cursor at a time');
  return { order, limit, after, before };
}

export function hasResponseQuery(url: URL): boolean { return url.href.includes('?'); }
