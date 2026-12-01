import type { ToolContext } from "../../tools.js";
import { WorkspaceRuntime } from "../workspace.js";
import { providerCredential } from "../../management/credentials.js";
import { HttpError } from "../../util.js";
import { parseJson } from "../../json.js";

export type Value = any;
export interface ExecutorProfile {
  credential_id: string;
  base_url: string;
  capabilities: {
    protocol: string;
    context_scope: string;
    version: number;
    memory_limits: string[];
    network_disabled: boolean;
    network_allowlist: boolean;
    atomic_boot_header: boolean;
    max_execution_ms: number;
    max_artifact_bytes: number;
  };
}
export class CodeTransport {
  readonly workspace: WorkspaceRuntime;
  constructor(
    readonly context: ToolContext,
    readonly executor?: ExecutorProfile,
  ) {
    this.workspace = new WorkspaceRuntime(context);
  }
  async request(
    path: string,
    method = "GET",
    body?: BodyInit,
    headers?: HeadersInit,
    timeout = 30000,
  ): Promise<Response> {
    if (!this.executor)
      return this.workspace.request(path, method, body, headers, timeout);
    const credential = await providerCredential(
      this.context.env,
      this.context.owner,
      this.executor.credential_id,
    );
    if (credential.base_url !== this.executor.base_url)
      throw new HttpError(409, "code_executor_route_changed");
    const h = new Headers(headers);
    h.set("Authorization", `Bearer ${credential.api_key}`);
    let response: Response;
    try {
      response = await fetch(`${this.executor.base_url}${path}`, {
        method,
        body,
        headers: h,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new HttpError(409, "code_executor_outcome_unknown");
    }
    if (response.status >= 300 && response.status < 400)
      throw new HttpError(502, "code_executor_redirect_rejected");
    return response;
  }
  json(path: string, body: Value, timeout = 120000): Promise<Response> {
    return this.request(
      path,
      "POST",
      JSON.stringify(body),
      { "Content-Type": "application/json" },
      timeout,
    );
  }
  async ready(): Promise<void> {
    if (!this.executor) await this.workspace.ready();
  }
  async boot(): Promise<string> {
    if (!this.executor)
      return (
        (await this.context.state.storage.get<string>("workspace:boot")) ?? ""
      );
    const response = await this.request("/health");
    if (!response.ok) throw new HttpError(503, "code_executor_unavailable");
    const health = await boundedJson(response);
    if (typeof health.boot_id !== "string" || !health.boot_id)
      throw new HttpError(502, "code_executor_protocol_error");
    return health.boot_id;
  }
  async live(cid: string, boot: string): Promise<boolean> {
    if (!this.executor && !this.context.state.container?.running) return false;
    if ((await this.boot()) !== boot) return false;
    const response = await this.request(`/v1/python/contexts/${cid}`);
    if (response.status === 404) return false;
    if (!response.ok)
      throw new HttpError(503, "code_context_inspect_unavailable");
    const value = await boundedJson(response);
    if (value.container_id !== cid || value.status !== "running")
      throw new HttpError(502, "code_protocol_error");
    return true;
  }
}
export async function resolveExecutor(
  context: Pick<ToolContext, "env" | "owner" | "agent">,
): Promise<ExecutorProfile | undefined> {
  const service = context.agent.tool_services?.code_interpreter;
  if (service?.provider !== "workspace_daemon") return undefined;
  const credential = await providerCredential(
    context.env,
    context.owner,
    service.credential_id,
  );
  const response = await fetch(
    `${credential.base_url}/v1/python/capabilities`,
    {
      headers: { Authorization: `Bearer ${credential.api_key}` },
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!response.ok) throw new HttpError(503, "code_executor_unavailable");
  const capabilities = await boundedJson(response);
  if (
    capabilities.protocol !== "workspace-daemon" ||
    capabilities.context_scope !== "instance" ||
    capabilities.version !== 1 ||
    capabilities.atomic_boot_header !== true ||
    !Array.isArray(capabilities.memory_limits)
  )
    throw new HttpError(400, "code_executor_protocol_unsupported");
  return {
    credential_id: service.credential_id,
    base_url: credential.base_url,
    capabilities,
  };
}
export async function boundedBytes(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const length = Number(response.headers.get("Content-Length"));
  if (length > limit) {
    await response.body?.cancel();
    throw new HttpError(502, "code_reply_too_large");
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new HttpError(502, "code_reply_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
export async function boundedJson(response: Response): Promise<Value> {
  try {
    return parseJson<Value>(
      new TextDecoder().decode(await boundedBytes(response, 32 * 1024 * 1024)),
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "code_protocol_error");
  }
}
