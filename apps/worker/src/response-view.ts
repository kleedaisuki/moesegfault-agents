import { cloneJson, copyNumberSources } from './json.js';
import { publicUsage, type Usage, type Value } from './provider.js';
import { publicPrompt } from './prompts.js';

function publicTool(source: Value): Value {
  const tool = cloneJson(source);
  if (tool.description == null) delete tool.description;
  if (tool.type === 'function') {
    tool.parameters ??= { type: 'object', properties: {} };
    if (tool.strict == null) delete tool.strict;
  }
  if (tool.type === 'namespace' && typeof tool.description !== 'string') tool.description = '';
  if (tool.type === 'mcp') { delete tool.authorization; delete tool.headers; }
  const policy = tool.type === 'code_interpreter' ? tool.container?.network_policy
    : tool.type === 'shell' ? tool.environment?.network_policy : undefined;
  if (policy && typeof policy === 'object') delete policy.domain_secrets;
  return tool;
}

export function responseView(response: Value, agent: string): Value {
  if (response.legacy_public_terminal) return response.legacy_public_terminal;
  const request = response.request;
  const usage = response.usage && response.usage.reported !== false ? publicUsage(response.usage as Usage) : null;
  const knownUsage = usage && response.usage.reasoning_tokens != null && response.usage.cache_write_tokens != null;
  const value: Value = {
    id: response.id, object: 'response', created_at: response.created_at, completed_at: response.completed_at,
    status: response.status, error: null, incomplete_details: null, output: cloneJson(response.output),
    model: request.model ?? agent, previous_response_id: request.previous_response_id ?? null,
    instructions: request.instructions ?? null, tools: (request.tools ?? []).map(publicTool),
    tool_choice: request.tool_choice ?? 'auto', parallel_tool_calls: request.parallel_tool_calls ?? true,
    max_output_tokens: request.max_output_tokens ?? null, temperature: request.temperature ?? null,
    top_p: request.top_p ?? null, text: request.text ?? { format: { type: 'text' } },
    reasoning: request.reasoning ?? null, metadata: request.metadata ?? {}, background: request.background ?? false,
    store: request.store ?? true, truncation: request.truncation ?? 'disabled',
    conversation: typeof request.conversation === 'string' ? { id: request.conversation } : request.conversation ?? null,
    max_tool_calls: request.max_tool_calls ?? null, top_logprobs: request.top_logprobs ?? null,
    prompt: request.prompt ?? null, prompt_cache_key: request.prompt_cache_key ?? null,
    prompt_cache_options: request.prompt_cache_options ?? null, prompt_cache_retention: request.prompt_cache_retention ?? null,
    context_management: request.context_management ?? null, safety_identifier: request.safety_identifier ?? null,
    user: request.user ?? null, moderation: request.moderation ?? null,
    usage: knownUsage ? usage : null, ...(usage && !knownUsage ? { agents_usage: usage } : {}),
  };
  if (response.effective_service_tier != null) value.service_tier = response.effective_service_tier;
  if (response.resolved_prompt && request.prompt) value.prompt = publicPrompt(response.resolved_prompt, request.prompt);
  if (response.cancel_requested) value.agents_cancel_requested = true;
  if (response.error) {
    value.error = { code: 'server_error', message: 'Agent execution failed; inspect session diagnostics' };
    value.agents_error_code = typeof response.error === 'string' ? response.error : response.error.code;
  }
  if (response.incomplete_reason) value.incomplete_details = { reason: response.incomplete_reason };
  copyNumberSources(request, value);
  return value;
}
