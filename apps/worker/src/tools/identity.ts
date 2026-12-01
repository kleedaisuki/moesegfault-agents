import type { ToolContext, ToolCall } from "../tools.js";
import { HttpError, encoder } from "../util.js";

export function operationIdentity(
  context: ToolContext,
  call: Pick<ToolCall, "id" | "call_id">,
  fallback: "item" | "call" = "item",
): string {
  const raw = call.call_id ?? call.id;
  if (!raw) return "";
  if (context.round !== undefined) {
    if (!Number.isSafeInteger(context.round) || context.round < 0)
      throw new HttpError(500, "invalid_tool_round");
    const run = context.runId ?? context.responseId ?? context.sessionId;
    return `${encoder.encode(run).length}:${run}:${context.round}:${encoder.encode(raw).length}:${raw}`;
  }
  const legacy =
    fallback === "call"
      ? (call.call_id ?? call.id)!
      : (call.id ?? call.call_id)!;
  return context.responseId ? `${context.responseId}:${legacy}` : legacy;
}
