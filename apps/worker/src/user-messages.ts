import { HttpError, readJson } from './util.js';

type Fields = Record<string, unknown>;
interface MessageFields extends Fields { role: string; tool_calls?: unknown[]; tool_call_id?: string | null }
export const invalidRequest = (message: string): never => { throw new HttpError(400, 'invalid_request_error', message); };
export const invalidMessageBody = (): never => invalidRequest('Request body is not valid for this endpoint');
export const isObject = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);

export async function readManagementBody(req: Request): Promise<unknown> {
  try { return await readJson(req); }
  catch (error) {
    if (error instanceof HttpError && error.code === 'invalid_request_body') return invalidMessageBody();
    if (error instanceof HttpError && error.code === 'body_too_large') throw new HttpError(413, error.code, 'Body exceeds 1 MiB');
    throw error;
  }
}

function isToolCall(call: unknown): boolean {
  return isObject(call) && typeof call.id === 'string' && typeof call.type === 'string'
    && isObject(call.function) && typeof call.function.name === 'string' && typeof call.function.arguments === 'string';
}

function isMessage(message: unknown): message is MessageFields {
  return isObject(message) && typeof message.role === 'string'
    && (!Object.hasOwn(message, 'tool_calls') || Array.isArray(message.tool_calls) && message.tool_calls.every(isToolCall))
    && (message.tool_call_id == null || typeof message.tool_call_id === 'string');
}

export function messageFields(value: unknown): MessageFields[] {
  if (!Array.isArray(value) || !value.every(isMessage)) return invalidMessageBody();
  return value;
}

export function userMessages(messages: MessageFields[]): { role: 'user'; content: string }[] {
  if (!messages.length || messages.length > 128) invalidRequest('Supply between 1 and 128 user messages');
  return messages.map(message => {
    if (message.role !== 'user' || message.tool_calls?.length || message.tool_call_id != null
      || Object.keys(message).some(key => !['role', 'content', 'tool_calls', 'tool_call_id'].includes(key))) {
      invalidRequest('Only user messages may be appended; instructions and tool execution are managed by the server');
    }
    const text = message.content;
    if (typeof text !== 'string' || !text.trim()) return invalidRequest('Message content must be nonempty text');
    return { role: 'user', content: text };
  });
}
