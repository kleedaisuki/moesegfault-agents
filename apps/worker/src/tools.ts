import type { OperationScope } from "./tools/gate.js";
import { operationIdentity } from "./tools/identity.js";
import type { Env } from "./types.js";
import { HttpError } from "./util.js";
import { WorkspaceRuntime } from "./tools/workspace.js";

export const REGISTRY_VERSION = "2026-10-25.1";
type Value = any;
export interface ToolCall {
  id?: string;
  call_id?: string;
  name: string;
  arguments: string;
}
export interface ToolContext {
  env: Env;
  owner: string;
  sessionId: string;
  responseId?: string;
  runId?: string;
  resourcePricingJson?: string;
  operationScope?: OperationScope;
  round?: number;
  traceparent?: string;
  agent: Value;
  state: DurableObjectState;
  signal?: AbortSignal;
}
export { operationIdentity } from "./tools/identity.js";

export interface ToolResult {
  output: string;
  items?: Value[];
}

const definitions: Value[] = [
  {
    type: "function",
    name: "time",
    description: "Get the current UTC time and Unix timestamp in milliseconds.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "bash",
    description:
      "Run bash in the session's persistent workspace. Commands are non-interactive.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, maxLength: 65536 },
        timeout_ms: { type: "integer", minimum: 100, maximum: 300000 },
        cwd: {
          type: "string",
          description: "Path relative to the workspace root.",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "workspace_commit",
    description:
      "Persist the current workspace as an immutable version in your Space. Returns a version ID you can use to download or restore it later.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "workspace_versions",
    description:
      "List saved workspace versions across your Space, newest first. Versions are immutable and may be downloaded or restored.",
    parameters: {
      type: "object",
      properties: {
        after: {
          type: "string",
          description: "Continue after this saved version ID.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "workspace_restore",
    description:
      "Restore a saved workspace version from your Space into this workspace. The current workspace is saved first so your work is not lost.",
    parameters: {
      type: "object",
      properties: {
        version_id: { type: "string", minLength: 1, maxLength: 100 },
      },
      required: ["version_id"],
      additionalProperties: false,
    },
  },
];

export function registeredTools(agent: Value): Value[] {
  const selected = new Set<string>(
    (agent.tools ?? ["time"]).map((tool: Value) =>
      typeof tool === "string" ? tool : (tool.name ?? tool.function?.name),
    ),
  );
  return definitions
    .filter(
      (definition) =>
        selected.has(definition.name) &&
        (definition.name === "time" || agent.workspace),
    )
    .map((definition) => structuredClone(definition));
}

export function isRegisteredTool(agent: Value, name: string): boolean {
  return registeredTools(agent).some((definition) => definition.name === name);
}

export function parseToolArguments(call: ToolCall): Record<string, Value> {
  let arguments_: Value;
  try {
    arguments_ = JSON.parse(call.arguments);
  } catch {
    throw new HttpError(
      400,
      "invalid_tool_arguments",
      `${call.name} arguments must be a JSON object`,
    );
  }
  if (
    !arguments_ ||
    typeof arguments_ !== "object" ||
    Array.isArray(arguments_)
  )
    throw new HttpError(
      400,
      "invalid_tool_arguments",
      `${call.name} arguments must be a JSON object`,
    );
  return arguments_;
}

function only(arguments_: Record<string, Value>, allowed: string[]): void {
  if (Object.keys(arguments_).some((name) => !allowed.includes(name)))
    throw new HttpError(
      400,
      "invalid_tool_arguments",
      "Tool arguments do not match the registered schema",
    );
}

function versionOutput(value: Value): Value {
  return {
    id: value.id,
    name: value.name,
    created_at_ms: value.created_at_ms,
    size_bytes: value.archive_bytes,
    sha256: value.sha256,
  };
}

export async function executeTool(
  context: ToolContext,
  call: ToolCall,
): Promise<ToolResult> {
  if (!isRegisteredTool(context.agent, call.name))
    throw new HttpError(
      400,
      "unregistered_tool",
      `Unregistered tool: ${call.name}`,
    );
  const arguments_ = parseToolArguments(call);
  if (call.name === "time") {
    only(arguments_, []);
    const date = new Date();
    return {
      output: JSON.stringify({
        utc: date.toISOString(),
        unix_ms: date.getTime(),
      }),
    };
  }
  const workspace = new WorkspaceRuntime(context);
  const operation = operationIdentity(context, call);
  if (call.name === "bash") {
    only(arguments_, ["command", "timeout_ms", "cwd"]);
    const { command, cwd } = arguments_;
    const timeout_ms = arguments_.timeout_ms ?? 30000;
    if (
      typeof command !== "string" ||
      !command.trim() ||
      new TextEncoder().encode(command).length > 65536
    )
      throw new HttpError(
        400,
        "invalid_tool_arguments",
        "command must contain 1 to 65536 bytes",
      );
    if (
      !Number.isInteger(timeout_ms) ||
      timeout_ms < 100 ||
      timeout_ms > 300000
    )
      throw new HttpError(
        400,
        "invalid_tool_arguments",
        "timeout_ms must be between 100 and 300000",
      );
    if (
      cwd !== undefined &&
      (typeof cwd !== "string" ||
        cwd.startsWith("/") ||
        cwd.includes("\\") ||
        cwd.includes("\0") ||
        cwd
          .split("/")
          .some((part: string) => part === ".." || part.includes(":")))
    )
      throw new HttpError(
        400,
        "invalid_tool_arguments",
        "cwd must be relative to the workspace root",
      );
    return {
      output: JSON.stringify(
        await workspace.bash(operation, {
          command,
          timeout_ms,
          ...(cwd === undefined ? {} : { cwd }),
        }),
      ),
    };
  }
  if (call.name === "workspace_versions") {
    only(arguments_, ["after", "limit"]);
    const limit = arguments_.limit ?? 50;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (arguments_.after !== undefined &&
        (typeof arguments_.after !== "string" ||
          !arguments_.after ||
          arguments_.after.length > 100))
    )
      throw new HttpError(
        400,
        "invalid_tool_arguments",
        "limit must be between 1 and 100 and after must be a saved version ID",
      );
    return {
      output: JSON.stringify(await workspace.versions(arguments_.after, limit)),
    };
  }
  if (call.name === "workspace_commit") {
    only(arguments_, ["name"]);
    if (
      arguments_.name !== undefined &&
      (typeof arguments_.name !== "string" ||
        !arguments_.name.trim() ||
        new TextEncoder().encode(arguments_.name).length > 100)
    )
      throw new HttpError(
        400,
        "invalid_tool_arguments",
        "name must contain 1 to 100 bytes",
      );
    return {
      output: JSON.stringify(
        versionOutput(await workspace.commit(operation, arguments_.name ?? "")),
      ),
    };
  }
  only(arguments_, ["version_id"]);
  if (
    typeof arguments_.version_id !== "string" ||
    !arguments_.version_id ||
    arguments_.version_id.length > 100
  )
    throw new HttpError(
      400,
      "invalid_tool_arguments",
      "version_id must be a saved version ID",
    );
  const restored = await workspace.restoreVersion(
    operation,
    arguments_.version_id,
  );
  return {
    output: JSON.stringify({
      ...restored,
      restored: versionOutput(restored.restored),
    }),
  };
}

export { WorkspaceRuntime };
