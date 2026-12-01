import type { Value } from './provider.js';
import { encoder, HttpError } from './util.js';

export interface WorkspaceOperation {
  operation: string;
  restore: boolean;
  value: Value;
}

export function workspaceOperation(value: Value, restore: boolean): WorkspaceOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_request', 'Workspace operation must be an object');
  }
  const allowed = restore ? ['operation_id', 'version_id'] : ['operation_id', 'name'];
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new HttpError(400, 'invalid_request', 'Unknown workspace operation field');
  }
  const operation = value.operation_id;
  if (typeof operation !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operation)) {
    throw new HttpError(400, 'invalid_operation_id', 'Provide a stable operation_id of 1 to 128 letters, digits, underscores or hyphens');
  }
  return { operation, restore, value };
}

export function workspaceArgument({ value, restore }: WorkspaceOperation): string {
  const argument = restore ? value.version_id : value.name ?? '';
  if (restore && (typeof argument !== 'string' || argument.length === 0 || encoder.encode(argument).length > 100)) {
    throw new HttpError(400, 'invalid_tool_arguments', 'version_id must be a saved version ID');
  }
  if (!restore && (typeof argument !== 'string' || (value.name != null && (!argument.trim() || encoder.encode(argument).length > 100)))) {
    throw new HttpError(400, 'invalid_tool_arguments', 'name must contain 1 to 100 bytes');
  }
  return argument;
}
