import { canonicalJson } from './json.js';
import { HttpError, encoder, sha256hex } from './util.js';
import type { Value } from './provider.js';

export interface Transcript {
  session: Value;
  messages: Value[];
  pending_messages: Value[];
  input_tokens: number;
  compact_count: number;
  exported_at_ms: number;
}

type Format = 'json' | 'jsonl' | 'markdown';
function requestedFormat(url: URL): Format {
  const fields = [...url.searchParams];
  if (!fields.length) return 'json';
  if (fields.length === 1 && fields[0]![0] === 'format' && ['json','jsonl','markdown'].includes(fields[0]![1])) return fields[0]![1] as Format;
  throw new HttpError(400, 'invalid_export_format', 'Use format=json, jsonl, or markdown');
}
function pretty(value: Value): string {
  const source = canonicalJson(value);
  let result = '', quoted = false, escaped = false, depth = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quoted) {
      result += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; result += char; continue; }
    if (char === '{' || char === '[') {
      result += char; depth++;
      if (source[index + 1] !== (char === '{' ? '}' : ']')) result += `\n${'  '.repeat(depth)}`;
      continue;
    }
    if (char === '}' || char === ']') {
      depth--;
      if (source[index - 1] !== (char === '}' ? '{' : '[')) result += `\n${'  '.repeat(depth)}`;
      result += char; continue;
    }
    if (char === ',') { result += `,\n${'  '.repeat(depth)}`; continue; }
    result += char === ':' ? ': ' : char;
  }
  return result;
}
function fenced(value: Value): string {
  const text = pretty(value);
  let longest = 0, current = 0;
  for (const char of text) { current = char === '`' ? current + 1 : 0; longest = Math.max(longest, current); }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}json\n${text}\n${fence}\n`;
}
function* chunks(transcript: Transcript, format: Format): Generator<string> {
  const metadata = { schema_version: 1, exported_at_ms: transcript.exported_at_ms, session: transcript.session, context: { input_tokens: transcript.input_tokens, compact_count: transcript.compact_count }, message_count: transcript.messages.length, pending_message_count: transcript.pending_messages.length };
  if (format === 'json') {
    yield `${canonicalJson(metadata).slice(0, -1)},"messages":[`;
    for (const [index, message] of transcript.messages.entries()) yield `${index ? ',' : ''}${canonicalJson(message)}`;
    yield '],"pending_messages":[';
    for (const [index, message] of transcript.pending_messages.entries()) yield `${index ? ',' : ''}${canonicalJson(message)}`;
    yield ']}\n'; return;
  }
  yield format === 'jsonl' ? `${canonicalJson({ ...metadata, type: 'session' })}\n` : `# Conversation\n\n${fenced(metadata)}`;
  for (const [kind, messages] of [['message', transcript.messages], ['pending_message', transcript.pending_messages]] as const) {
    for (const [sequence, message] of messages.entries()) yield format === 'jsonl' ? `${canonicalJson({ type: kind, sequence, message })}\n` : `\n## ${kind === 'message' ? 'Message' : 'Pending message'} ${sequence}\n\n${fenced(message)}`;
  }
}
export async function exportTranscript(url: URL, transcript: Transcript): Promise<Response> {
  const format = requestedFormat(url), identifier = /^[A-Za-z0-9_-]{1,128}$/.test(transcript.session.id) ? transcript.session.id : await sha256hex(transcript.session.id);
  const iterator = chunks(transcript, format), body = new ReadableStream<Uint8Array>({
    pull(controller) { const next = iterator.next(); if (next.done) controller.close(); else controller.enqueue(encoder.encode(next.value)); },
    cancel() { iterator.return(undefined); },
  });
  const mime = { json: 'application/json; charset=utf-8', jsonl: 'application/x-ndjson; charset=utf-8', markdown: 'text/markdown; charset=utf-8' }[format];
  return new Response(body, { headers: { 'Content-Type': mime, 'Content-Disposition': `attachment; filename="conversation-${identifier}.${format === 'markdown' ? 'md' : format}"`, 'X-Export-Message-Count': String(transcript.messages.length), 'X-Export-Pending-Count': String(transcript.pending_messages.length), 'X-Content-Type-Options': 'nosniff' } });
}
