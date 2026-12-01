import { tracing as platformTracing } from 'cloudflare:workers';
import { canonicalJson, cloneJson, stringifyJson, numberSource, copyNumberSources } from './json.js';
import { encoder, sha256hex } from './util.js';
type Fields = Record<string, unknown>;
const token = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && /^[a-zA-Z0-9_.:/-]+$/.test(value);
const randomHex = (): string => crypto.randomUUID().replaceAll('-', '');
export class TraceContext {
  private constructor(readonly trace_id: string, readonly span_id: string, private readonly flags: number) {}
  static parse(header: string | null | undefined): TraceContext | undefined {
    if (typeof header !== 'string' || encoder.encode(header).length < 55 || encoder.encode(header).length > 512 || header[2] !== '-' || header[35] !== '-' || header[52] !== '-') return undefined;
    const version = header.slice(0, 2), trace = header.slice(3, 35), span = header.slice(36, 52), flags = header.slice(53, 55);
    if (!/^[0-9a-f]{2}$/.test(version) || version === 'ff' || version === '00' && header.length !== 55 || header.length > 55 && header[55] !== '-' || !/^[0-9a-f]{32}$/.test(trace) || /^0+$/.test(trace) || !/^[0-9a-f]{16}$/.test(span) || /^0+$/.test(span) || !/^[0-9a-f]{2}$/.test(flags)) return undefined;
    return new TraceContext(trace, span, parseInt(flags, 16));
  }
  static fromTraceparent(header?: string | null): TraceContext {
    const prior = TraceContext.parse(header);
    return new TraceContext(prior?.trace_id ?? randomHex(), randomHex().slice(0, 16), (prior?.flags ?? 0) & 1);
  }
  child(): TraceContext { return new TraceContext(this.trace_id, randomHex().slice(0, 16), this.flags & 1); }
  traceparent(): string { return `00-${this.trace_id}-${this.span_id}-${(this.flags & 1).toString(16).padStart(2, '0')}`; }
  inject(headers: Headers): void { headers.set('traceparent', this.traceparent()); }
}
export function validatedBuildId(value: unknown): string { return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : 'unknown'; }
export interface SpanHandle { end(): void; fail(code: string): void }
export function startSpan(name: string, trace?: TraceContext, source?: { tracing?: Pick<Tracing, 'startSpan'> }): SpanHandle {
  let span: Span | undefined;
  try { span = (source?.tracing ?? platformTracing)?.startSpan(name); if (trace) span?.setAttribute('app.trace_id', trace.trace_id); } catch {}
  let ended = false;
  return {
    end(): void { if (ended) return; ended = true; try { span?.end(); } catch {} },
    fail(code: string): void { if (!ended && token(code, 128)) try { span?.setStatus({ code: 'error' }); span?.setAttribute('error.code', code); } catch {} },
  };
}
export async function traced<T>(name: string, trace: TraceContext | undefined, work: () => Promise<T>, source?: { tracing?: Pick<Tracing, 'startSpan'> }): Promise<T> {
  const span = startSpan(name, trace, source);
  try { return await work(); }
  catch (error) { span.fail(error && typeof error === 'object' && 'code' in error ? String(error.code) : 'operation_failed'); throw error; }
  finally { span.end(); }
}
const numericFields = new Set(["parser_line", "upstream_status", "declared_content_length", "received_bytes", "encrypted_storage_bytes", "image_bytes", "width", "height", "receipt_count", "provider_requests", "frames", "reasoning_tokens", "rendered_input_tokens", "parser_column", "request_bytes", "response_bytes", "declared_response_bytes", "upstream_error_code", "lock_wait_ms", "funding_ms", "rpc_ms", "observation_ms", "pending_deadline_ms", "duration_ms", "rows_read", "rows_written", "prompt_tokens", "completion_tokens", "cached_tokens", "total_tokens", "input_tokens", "output_tokens", "bytes", "snapshot_bytes", "turn", "round", "sequence", "status", "attempt", "count", "config_revision", "prefix_bytes", "context_updates"]);
const identifierFields = new Set(["codec", "execution_id", "owner_id", "model", "api", "cf_ray", "generation_id", "provider_request_id", "provider_generation_id", "provider_error_code", "expected_format", "actual_format", "price_revision", "error.type", "error_class", "stage", "protocol", "thinking_mode", "finish_reason", "ray_id", "content_type", "content_encoding", "input_sha256", "response_sha256", "conversation_id", "operation_id", "event_key", "response_id", "grant_event", "request_path", "error_type", "server_label", "mcp_method", "cause_code", "capacity_generation", "request_id", "session_id", "agent_id", "run_id", "trace_id", "span_id", "parent_span_id", "snapshot_id", "tool_call_id", "error_code", "provider", "tool", "tool_name", "phase", "outcome", "registry_version", "prefix_hash", "config_hash", "workspace_revision", "build_id", "prompt_layout", "tool_set_sha256", "context_layout", "catalog_revision", "observed_catalog_revision", "current_catalog_revision", "transport_alias", "prefix_hash_kind"]);
const booleanFields = new Set(["body_complete", "provider_completed", "confirmed_no_charge", "receipt_stored", "stream", "activated", "pending", "byok", "usage_reported", "restored", "success", "outcome_unknown"]);
const eventNames = new Set(["request.completed", "context.failed", "request.failed", "observer.completed", "observer.recovery", "run.started", "run.completed", "run.failed", "provider.completed", "provider.failed", "provider.compaction_started", "provider.compaction_completed", "mcp.transport", "mcp.discovery_failed", "tool.completed", "tool.failed", "session.checkpoint", "session.archived", "session.restored", "session.projection_pending", "workspace.checkpoint", "workspace.restored", "diagnostics.accepted", "resource.d1.batch"]);
function integerField(container: object, key: string, value: unknown, signed: boolean): boolean {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  const source = numberSource(container, key) ?? String(value);
  if (!/^-?\d+$/.test(source)) return false;
  const number = BigInt(source);
  return number >= (signed ? -9223372036854775808n : 0n) && number <= (signed ? 9223372036854775807n : 18446744073709551615n);
}
export function sanitizeFields(input: unknown, depth = 1): Fields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const output: Fields = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'observation' && depth > 0 && value && typeof value === 'object' && !Array.isArray(value)) { output[key] = sanitizeFields(value, depth - 1); continue; }
    if (key === 'mcp_protocol_error_code' && integerField(input, key, value, true)) output[key] = value;
    else if (numericFields.has(key) && integerField(input, key, value, false)) output[key] = value;
    else if (key === 'content_type' && typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9 /;=._+"-]*$/.test(value) && value.split(';')[0]!.trim().includes('/')) output[key] = value;
    else if (identifierFields.has(key) && token(value)) output[key] = value;
    else if (key === 'error_code' && typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9_.:/=-]*$/.test(value)) output[key] = value;
    else if (key === 'reported_cost_usd' && (typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' && value.length <= 128 && value.trim() === value && value.length > 0 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) >= 0)) output[key] = value;
    else if (booleanFields.has(key) && typeof value === 'boolean') output[key] = value;
  }
  copyNumberSources(input, output);
  return output;
}
export function eventName(event: string): string {
  if (eventNames.has(event) || ['provider.receipt_gc_deferred', 'provider.receipt_gc_completed'].includes(event)) return event;
  return /^(conversation\.|file_search\.|tool\.image_generation\.)/.test(event) && token(event, 96) ? event : 'operation';
}
export function emit(event: string, fields: unknown): void { console.log(stringifyJson({ event: eventName(event), timestamp_ms: Date.now(), schema_version: 1, fields: sanitizeFields(fields) })); }
export async function runProvenance(record: Record<string, any>, runId: string, buildId: unknown, traceId: string): Promise<Fields> {
  const configuration = record.configuration ?? { agent_revision: record.pinned.agent_revision, instructions: record.pinned.instructions, tools: record.pinned.tools, unavailable_tools: [] };
  const tools: Record<string, any>[] = configuration.tools ?? record.pinned.tools ?? [];
  const first = tools[0]?.version;
  return { agent_id: record.agent_id, session_id: record.id, run_id: runId, build_id: validatedBuildId(buildId), trace_id: traceId, config_revision: configuration.agent_revision, prefix_hash: await sha256hex(canonicalJson(record.pinned)), prefix_hash_kind: 'origin_provenance', context_layout: record.context_layout, catalog_revision: await sha256hex(canonicalJson({ tools, unavailable_tools: configuration.unavailable_tools ?? [] })), registry_version: first == null ? 'none' : tools.every(tool => tool.version === first) ? first : 'mixed' };
}
export function checkpointProvenance(sessionId: string, runId: string | undefined, snapshot: Record<string, any>): Fields {
  return { session_id: sessionId, ...(runId ? { run_id: runId } : {}), snapshot_id: snapshot.sha256, workspace_revision: String(snapshot.generation), snapshot_bytes: snapshot.archive_bytes };
}
