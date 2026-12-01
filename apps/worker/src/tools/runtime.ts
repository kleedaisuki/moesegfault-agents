import type { Env } from "../types.js";
import { HttpError } from "../util.js";
const known = new Set([
  "code_interpreter",
  "image_generation",
  "web_search",
  "file_search",
  "mcp",
  "tool_search",
  "programmatic_tool_calling",
  "shell",
  "apply_patch",
]);
export function requireRuntime(env: Env, name: string): void {
  const enabled = String(env.HOSTED_TOOL_RUNTIMES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (enabled.some((value) => !known.has(value)))
    throw new HttpError(500, "invalid_tool_runtime_configuration");
  if (!enabled.includes(name))
    throw new HttpError(
      400,
      "tool_runtime_unavailable",
      "The requested hosted tool is not enabled on this deployment",
    );
}
