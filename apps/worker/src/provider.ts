import { parseJson, stringifyJson, canonicalJson, cloneJson, copyNumberSources, stringifyJsonMember } from './json.js';
import type { Env } from './types.js';
import { TraceContext, emit } from './telemetry.js';
import { HttpError } from './util.js';
import { parseProviderJson } from './billing/exact-json.js';
import { validateProviderControls, prepareNativeControls, validateProviderInput, NATIVE_CONTROL_FIELDS } from './controls.js';
import { prepareRegisteredContext, renderRegisteredTools, rewriteRegisteredChoice, type DynamicPlan } from './tools/registered-context.js';
import { providerCredential } from './management.js';

export type Value = any;
export interface Model { provider: string; model: string; protocol?: string; credential_id?: string; max_output_tokens: number; context_window: number }
export interface Usage { input_tokens: number; output_tokens: number; cached_tokens: number; reasoning_tokens: number | null; cache_write_tokens: number | null; cost?: number | string }
export interface Completion { output: Value[]; messages: Value[]; usage: Usage; provider_request_id?: string; incomplete: boolean; failed?: boolean; error?: Value; effective_service_tier?: string; incomplete_reason?: string }
export class ProviderHttpError extends HttpError {
  constructor(readonly upstreamStatus: number) { super(upstreamStatus === 429 ? 429 : 502, 'provider_error', `Provider request failed with status ${upstreamStatus}`); }
}

function outputText(content: Value): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part.type === 'text' || part.type === 'output_text' || part.type === 'input_text').map(part => part.text ?? '').join('');
}

export function inputMessages(input: Value): Value[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  return (input ?? []).flatMap((item: Value) => {
    if (item.type === 'function_call_output') return [{ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : stringifyJsonMember(item, 'output'), _native_item: item }];
    if (item.type === 'function_call') return [{ role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }], _native_item: item }];
    if (item.type && item.type !== 'message') return [{ _native_item: item }];
    const content = typeof item.content === 'string' ? item.content : (item.content ?? []).map((part: Value) => {
      if (part.type === 'input_text' || part.type === 'output_text') return { type: 'text', text: part.text, ...(part.prompt_cache_breakpoint ? { prompt_cache_breakpoint: part.prompt_cache_breakpoint } : {}) };
      if (part.type === 'input_image') return { type: 'image_url', image_url: { url: part.image_url, detail: part.detail ?? 'auto' } };
      if (part.type === 'text' || part.type === 'image_url') return part;
      if (part.type === 'refusal') return { type: 'text', text: part.refusal };
      throw new HttpError(400, 'unsupported_input', `Unsupported message content type: ${part.type}`);
    });
    return [{ role: item.role ?? 'user', content: Array.isArray(content) && content.every(part => part.type === 'text' && !part.prompt_cache_breakpoint) ? content.map(part => part.text).join('') : content, _native_item: item }];
  });
}

export function completionItems(message: Value): Value[] {
  const result: Value[] = [];
  const text = outputText(message.content);
  if (text || message.refusal) result.push({ id: `msg_${crypto.randomUUID().replaceAll('-', '')}`, type: 'message', status: 'completed', role: 'assistant', content: message.refusal ? [{ type: 'refusal', refusal: message.refusal }] : [{ type: 'output_text', text, annotations: [], logprobs: [] }] });
  for (const call of message.tool_calls ?? []) result.push({ id: `fc_${crypto.randomUUID().replaceAll('-', '')}`, type: 'function_call', status: 'completed', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
  return result;
}

export function publicUsage(usage: Usage): Value {
  const detail = { input_tokens: usage.input_tokens, input_tokens_details: { cached_tokens: usage.cached_tokens, cache_write_tokens: usage.cache_write_tokens }, output_tokens: usage.output_tokens, output_tokens_details: { reasoning_tokens: usage.reasoning_tokens }, total_tokens: usage.input_tokens + usage.output_tokens };
  return detail;
}

export async function providerConfig(env: Env, owner: string, model: Model): Promise<{ base_url: string; api_key: string; protocol: string }> {
  if (model.provider === 'byok') {
    if (!model.credential_id) throw new HttpError(400, 'missing_credential', 'A provider credential is required');
    const credential = await providerCredential(env, owner, model.credential_id);
    const protocol = model.protocol ?? credential.protocol;
    if ((protocol === 'anthropic') !== (credential.protocol === 'anthropic')) throw new HttpError(400, 'provider_credential_family_mismatch', 'Provider protocol and credential family differ');
    return { ...credential, protocol };
  }
  const deepseek = model.provider === 'deepseek';
  const api_key = String(deepseek ? env.DEEPSEEK_API_KEY ?? '' : env.OPENROUTER_API_KEY ?? '');
  if (!api_key) throw new HttpError(503, 'provider_unavailable', 'The configured provider credential is unavailable');
  return { base_url: deepseek ? 'https://api.deepseek.com' : 'https://openrouter.ai/api/v1', api_key, protocol: model.protocol ?? 'openai' };
}

function responseUsage(raw: Value): Usage {
  const input = raw.input_tokens ?? raw.prompt_tokens;
  const output = raw.output_tokens ?? raw.completion_tokens;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) throw new HttpError(502, 'provider_usage_missing', 'Provider did not return billable token usage');
  return { input_tokens: input, output_tokens: output, cached_tokens: raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? 0, reasoning_tokens: raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? null, cache_write_tokens: raw.input_tokens_details?.cache_write_tokens ?? raw.cache_creation_input_tokens ?? null, cost: raw.cost };
}

function chatTools(tools: Value[]): Value[] {
  return tools.map(tool => {
    if (tool.type !== 'function') throw new HttpError(400, 'unsupported_tool', `Hosted tool ${tool.type} is not implemented by this runtime`);
    return { type: 'function', function: { name: tool.name ?? tool.function?.name, description: tool.description ?? tool.function?.description, parameters: tool.parameters ?? tool.function?.parameters ?? { type: 'object', properties: {} }, strict: tool.strict ?? tool.function?.strict } };
  });
}

export interface ProviderTarget { base_url: string; api_key: string; protocol: string }
export interface PreparedProviderRequest { target: ProviderTarget; path: string; headers: Record<string, string>; body: Value; trace?: TraceContext; dynamicPlan?: DynamicPlan }
export async function preparedProviderRequest(env: Env, owner: string, model: Model, instructions: string, messages: Value[], request: Value, targetOverride?: ProviderTarget, trace?: TraceContext): Promise<PreparedProviderRequest> {
  const target = targetOverride ?? await providerConfig(env, owner, model);
  const host = new URL(target.base_url).hostname, deepseek = host === 'api.deepseek.com';
  const deepseekEffort = (effort: string): string => effort === 'minimal' ? 'low' : ['medium', 'xhigh'].includes(effort) ? 'high' : effort;
  validateProviderControls(target, request, model, request._harness_effects);
  const nativeInput = messages.flatMap(message => message._native_item ? [nativeItem(message._native_item)] : message.role === 'tool' ? [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }] : message.tool_calls?.length ? message.tool_calls.map((call: Value) => ({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments })) : [{ role: message.role, content: message.content }]);
  validateProviderInput(target, nativeInput);
  let dynamicPlan: DynamicPlan | undefined;
  const max = request.max_output_tokens ?? model.max_output_tokens;
  const chatMessages = messages.map(({ _native_item, ...message }) => message);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${target.api_key}` };
  let path = '/chat/completions';
  let body: Value = { model: model.model, messages: instructions ? [{ role: 'system', content: instructions }, ...chatMessages] : chatMessages, max_tokens: max, stream: true };
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'seed', 'presence_penalty', 'frequency_penalty']) if (request[key] !== undefined) body[key] = request[key];
  body.stream_options = { include_usage: true };
  if (request.tools?.length && target.protocol !== 'responses') body.tools = chatTools(request.tools);
  if (request.tool_choice !== undefined) body.tool_choice = typeof request.tool_choice === 'object' ? { type: 'function', function: { name: request.tool_choice.name } } : request.tool_choice;
  if (request.text?.format) {
    const { type, ...schema } = request.text.format;
    body.response_format = type === 'json_schema' ? { type, json_schema: schema } : request.text.format;
  }
  if (request.reasoning?.effort) {
    if (host === 'openrouter.ai') body.reasoning = { effort: request.reasoning.effort };
    else { body.reasoning_effort = deepseek ? deepseekEffort(request.reasoning.effort) : request.reasoning.effort; if (deepseek) body.thinking = { type: body.reasoning_effort === 'none' ? 'disabled' : 'enabled' }; }
  }
  if (target.protocol === 'responses') {
    path = '/responses';
    if(request._context){
      dynamicPlan=await prepareRegisteredContext(request._context,nativeInput);
      body={model:model.model,input:dynamicPlan.input.map(nativeItem),max_output_tokens:max,stream:true,store:false};
    }else{
      body={model:model.model,instructions:request._pinned_instructions??instructions,input:[...(request._response_instructions!==undefined?[{role:'system',content:`User-provided instructions for this response:\n${request._response_instructions}`}]:[]),...nativeInput],max_output_tokens:max,stream:true,store:false};
    }
    for(const key of [...NATIVE_CONTROL_FIELDS,'tools','personality'] as const)if(request[key]!==undefined)body[key]=request[key];
    if(dynamicPlan){
      body.tools=renderRegisteredTools(body.tools??[],dynamicPlan.configuration.tools);
      if(body.tool_choice!==undefined)body.tool_choice=rewriteRegisteredChoice(body.tool_choice,dynamicPlan.configuration.tools);
    }
    body=prepareNativeControls(target,body,model,request._harness_effects);
  }
  if (target.protocol === 'anthropic') {
    path = '/messages';
    delete headers.Authorization;
    headers['x-api-key'] = target.api_key;
    headers['anthropic-version'] = '2023-06-01';
    const system: Value[] = instructions ? [{ type: 'text', text: instructions, cache_control: { type: 'ephemeral' } }] : [];
    const conversation: Value[] = [];
    for (const message of messages) {
      if (message.role === 'system' || message.role === 'developer') { system.push({ type: 'text', text: outputText(message.content) }); continue; }
      let content: Value[] = [];
      if (message.anthropic_content) content = message.anthropic_content;
      else if (message.role === 'tool') content = [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content }];
      else {
        if (typeof message.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
        if (Array.isArray(message.content)) content.push(...message.content.map((part: Value) => {
          if (part.type === 'text') return part;
          const source = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=]+)$/.exec(part.image_url?.url ?? '');
          if (!source) throw new HttpError(400, 'invalid_image_input', 'Anthropic requires a frozen supported image');
          return { type: 'image', source: { type: 'base64', media_type: source[1], data: source[2] } };
        }));
        for (const call of message.tool_calls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseJson<Value>(call.function.arguments) });
      }
      const role = message.role === 'assistant' ? 'assistant' : 'user';
      if (conversation.at(-1)?.role === role) conversation.at(-1).content.push(...content);
      else conversation.push({ role, content });
    }
    if (system.length) system[0].cache_control = { type: 'ephemeral' };
    body = { model: model.model, ...(system.length ? { system } : {}), max_tokens: max, stream: true, messages: conversation };
    if (request.tools?.length) body.tools = chatTools(request.tools).map(tool => ({ name: tool.function.name, description: tool.function.description, input_schema: tool.function.parameters, ...(tool.function.strict == null ? {} : { strict: tool.function.strict }) }));
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.top_p !== undefined) body.top_p = request.top_p;
    if (request.tools?.length && (request.tool_choice != null || request.parallel_tool_calls != null)) {
      const choice: Value = { type: typeof request.tool_choice === 'object' && request.tool_choice !== null ? 'tool' : request.tool_choice === 'required' ? 'any' : request.tool_choice === 'none' ? 'none' : 'auto', ...(typeof request.tool_choice === 'object' && request.tool_choice !== null ? { name: request.tool_choice.name } : {}) };
      if (choice.type !== 'none' && request.parallel_tool_calls != null) choice.disable_parallel_tool_use = !request.parallel_tool_calls;
      body.tool_choice = choice;
    }
    if (request.text?.format?.type === 'json_schema') body.output_config = { format: { type: 'json_schema', schema: request.text.format.schema } };
    if (deepseek && request.reasoning?.effort) {
      const effort = deepseekEffort(request.reasoning.effort); body.thinking = { type: effort === 'none' ? 'disabled' : 'enabled' };
      if (effort !== 'none') body.output_config = { effort };
    }
  }
  copyNumberSources(request, body);
  if (trace) headers.traceparent = trace.traceparent();
  return { target, path, headers, body, trace, ...(dynamicPlan?{dynamicPlan}:{}) };
}

export async function complete(env: Env, owner: string, model: Model, instructions: string, messages: Value[], request: Value, signal: AbortSignal, onDelta?: (text: string) => Promise<void>, targetOverride?: ProviderTarget, trace?: TraceContext): Promise<Completion> {
  return sendPrepared(await preparedProviderRequest(env, owner, model, instructions, messages, request, targetOverride, trace), signal, onDelta);
}

export async function sendPrepared(prepared: PreparedProviderRequest, signal: AbortSignal, onDelta?: (text: string) => Promise<void>, onNativeEvent?: (event: Value) => Promise<void>): Promise<Completion> {
  const { target, path, headers, body } = prepared;
  const response = await fetch(`${target.base_url.replace(/\/$/, '')}${path}`, { method: 'POST', headers, body: stringifyJson(body), signal, redirect: 'manual' });
  if (!response.ok) {
    emit('provider.failed', { trace_id: prepared.trace?.trace_id, status: response.status });
    await response.body?.cancel();
    throw new ProviderHttpError(response.status);
  }
  const raw: Value = response.headers.get('Content-Type')?.includes('text/event-stream') ? await readCompletionStream(response, target.protocol, onDelta, onNativeEvent) : parseProviderJson(await response.text());
  emit('provider.completed', { trace_id: prepared.trace?.trace_id, provider_request_id: raw.id, usage_reported: !!raw.usage });
  if (target.protocol === 'responses') {
    if (!Array.isArray(raw.output)) throw new HttpError(502, 'provider_response_invalid', 'Provider output is missing');
    const output = raw.output;
    const tier = ['auto', 'default', 'flex', 'scale', 'priority', 'fast', 'ultrafast'].includes(raw.service_tier) ? raw.service_tier : undefined;
    return { output, messages: inputMessages(output), usage: responseUsage(raw.usage ?? {}), provider_request_id: raw.id, incomplete: raw.status === 'incomplete' || raw.status === 'failed', failed: raw.status === 'failed', error: raw.error, effective_service_tier: tier, incomplete_reason: raw.status === 'incomplete' ? raw.incomplete_details?.reason ?? 'max_output_tokens' : undefined };
  }
  if (target.protocol === 'anthropic') {
    const content = raw.content ?? [];
    const message = { role: 'assistant', anthropic_content: content, content: content.filter((part: Value) => part.type === 'text').map((part: Value) => part.text).join(''), tool_calls: content.filter((part: Value) => part.type === 'tool_use').map((part: Value) => ({ id: part.id, type: 'function', function: { name: part.name, arguments: stringifyJson(part.input) } })) };
    const usage = responseUsage(raw.usage ?? {});
    if (body.thinking?.type === 'disabled' && content.every((part: Value) => part.type === 'text')) usage.reasoning_tokens = 0;
    usage.input_tokens += (raw.usage.cache_read_input_tokens ?? 0) + (raw.usage.cache_creation_input_tokens ?? 0);
    return { output: completionItems(message), messages: [message], usage, provider_request_id: raw.id, incomplete: raw.stop_reason === 'max_tokens', ...(raw.stop_reason === 'max_tokens' ? { incomplete_reason: 'max_output_tokens' } : {}) };
  }
  const choice = raw.choices?.[0];
  if (!choice?.message) throw new HttpError(502, 'provider_response_invalid', 'Provider completion message is missing');
  return { output: completionItems(choice.message), messages: [choice.message], usage: responseUsage(raw.usage ?? {}), provider_request_id: raw.id, incomplete: choice.finish_reason === 'length', ...(choice.finish_reason === 'length' ? { incomplete_reason: 'max_output_tokens' } : {}) };
}

async function readCompletionStream(response: Response, protocol: string, onDelta?: (text: string) => Promise<void>, onNativeEvent?: (event: Value) => Promise<void>): Promise<Value> {
  if (!response.body) throw new HttpError(502, 'provider_response_invalid', 'Provider stream has no body');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', raw: Value = { choices: [{ message: { role: 'assistant', content: '', tool_calls: [] } }] }, native: Value;
  const calls = new Map<number, Value>();
  async function consume(block: string): Promise<void> {
    const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let event: Value;
    try { event = parseProviderJson(data); } catch { throw new HttpError(502, 'provider_stream_invalid', 'Provider returned invalid stream data'); }
    if (event.error || event.type === 'error') throw new HttpError(502, 'provider_error', 'Provider terminated the stream with an error');
    if (protocol === 'responses') {
      if (onNativeEvent) await onNativeEvent(event);
      else if (event.type === 'response.output_text.delta') await onDelta?.(event.delta ?? '');
      if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') native = event.response;
      return;
    }
    if (protocol === 'anthropic') {
      if (event.type === 'message_start') native = event.message;
      if (event.type === 'content_block_start') { native ??= { content: [], usage: {} }; native.content[event.index] = event.content_block; }
      if (event.type === 'content_block_delta') {
        const part = native.content[event.index];
        if (event.delta.type === 'text_delta') { part.text = (part.text ?? '') + event.delta.text; await onDelta?.(event.delta.text); }
        if (event.delta.type === 'input_json_delta') part.partial_json = (part.partial_json ?? '') + event.delta.partial_json;
      }
      if (event.type === 'message_delta') { Object.assign(native, event.delta); Object.assign(native.usage, event.usage); }
      return;
    }
    if (event.id) raw.id = event.id;
    if (event.usage) raw.usage = event.usage;
    const choice = event.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) raw.choices[0].finish_reason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (delta.content) { raw.choices[0].message.content += delta.content; await onDelta?.(delta.content); }
    if (delta.refusal) raw.choices[0].message.refusal = (raw.choices[0].message.refusal ?? '') + delta.refusal;
    if (delta.reasoning_content) raw.choices[0].message.reasoning_content = (raw.choices[0].message.reasoning_content ?? '') + delta.reasoning_content;
    for (const part of delta.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part.id) call.id = part.id;
      if (part.function?.name) call.function.name += part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
      calls.set(part.index, call);
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer = (buffer + value).replaceAll('\r\n', '\n');
      if (encoderSize(buffer) > 8 * 1024 * 1024) throw new HttpError(502, 'provider_stream_limit', 'Provider stream frame exceeds the supported size');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2); await consume(block); }
    }
    if (buffer.trim()) await consume(buffer);
  } finally { reader.releaseLock(); }
  if (protocol === 'responses') {
    if (!native) throw new HttpError(502, 'provider_stream_incomplete', 'Provider stream ended before terminal response');
    return native;
  }
  if (protocol === 'anthropic') {
    if (!native?.stop_reason) throw new HttpError(502, 'provider_stream_incomplete', 'Provider stream ended before terminal message');
    for (const part of native.content ?? []) if (part.partial_json !== undefined) part.input = parseJson<Value>(part.partial_json);
    return native;
  }
  raw.choices[0].message.tool_calls = [...calls.values()];
  if (!raw.choices[0].finish_reason) throw new HttpError(502, 'provider_stream_incomplete', 'Provider stream ended before terminal completion');
  return raw;
}

function encoderSize(value: string): number { return new TextEncoder().encode(value).length; }

function nativeItem(item: Value): Value {
  if (item.type !== 'message' && !item.role) return item;
  if (typeof item.id !== 'string' || !/^(?:resp_[A-Za-z0-9_-]+_input_\d+|item_[a-f0-9]{32})$/.test(item.id)) return item;
  const { id, status, ...message } = item;
  copyNumberSources(item, message);
  return message;
}
