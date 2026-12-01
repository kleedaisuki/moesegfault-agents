import { parseJson } from './json.js';
import { Tokenizer, initSync } from '../vendor/tokenizers/tokenizers_wasm.js';
import TOKENIZER_MODULE from '../vendor/tokenizers/tokenizers_wasm_bg.wasm';
import plain from '../assets/deepseek/plain.json.gz';
import metadata from '../assets/deepseek/plain-metadata.json';
import { sha256hex, HttpError } from './util.js';
import { profile, type RecordValue } from './tokenizer/convert.js';
import { renderDeepSeek } from './tokenizer/render.js';
import { imageAdjustment } from './tokenizer/images.js';
export { renderDeepSeek } from './tokenizer/render.js';
const special = {
  v4: new Set([...metadata.common,...metadata.v4]),
  v41: new Set([...metadata.common,...metadata.v41]),
};
const engine = initSync({module:TOKENIZER_MODULE});
let warm: Promise<Tokenizer> | undefined;
function load(): Promise<Tokenizer> {
  warm ??= (async () => {
    const data = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    if (data.byteLength !== metadata.plain_bytes || await sha256hex(new Uint8Array(data)) !== metadata.plain_sha256) throw new HttpError(500,'token_count_asset_invalid');
    return Tokenizer.from_json(new TextDecoder().decode(data));
  })();
  return warm;
}
export async function countPlainDeepSeek(text: string): Promise<number> { return (await load()).encode(text,{addSpecialTokens:false,padding:false,truncation:false}).length; }
export async function countDeepSeek(model: string, body: unknown): Promise<number> {
  const rendered = renderDeepSeek(model,body as RecordValue), current = await load(), tokens = special[profile(model)];
  let count = imageAdjustment(rendered.images);
  for (const part of rendered.prompt.parts) {
    if (part.special) { if (!tokens.has(part.text)) throw new HttpError(422,'token_count_encoding_failed'); count++; }
    else count += current.encode(part.text,{addSpecialTokens:false,padding:false,truncation:false}).length;
  }
  return count;
}

export async function countDeepSeekAnthropic(model: string, body: RecordValue): Promise<number> {
  const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value) || value.some(part => part.type !== 'text')) throw new HttpError(422,'token_count_input_unsupported');
    return value.map(part => part.text).join('\n\n');
  };
  if (body.tools?.length) throw new HttpError(422,'token_count_tool_unsupported');
  return countDeepSeek(model,{ model, instructions:body.system ? text(body.system) : undefined,
    input:(body.messages ?? []).map((message: RecordValue)=>({role:message.role,content:text(message.content)})),
    reasoning:{effort:body.thinking?.type === 'disabled' ? 'none' : body.output_config?.effort ?? 'high'} });
}

export async function countRawDeepSeek(model: string, wire: string): Promise<number> { return countDeepSeek(model,parseJson(wire)); }

export function tokenizerMemoryBytes(): number { return engine.memory.buffer.byteLength; }
