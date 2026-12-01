import { legacyImageExecutionKey, legacyReceiptBase, readLegacyImageReceipt, restoreLegacyImageHold, legacyImageUsage } from './image-legacy.js';
export { legacyImageExecutionKey } from './image-legacy.js';
import { TraceContext, emit, traced } from '../telemetry.js';
import { parseJson, stringifyJson, canonicalJson, cloneJson, numberSource } from '../json.js';
import type { Env } from '../types.js';
import { operationIdentity } from './identity.js';
import type { ToolCall, ToolContext, ToolResult } from '../tools.js';
import { HttpError, encoder, sha256hex, seconds, seal, unseal } from '../util.js';
import { providerCredential, normalizeBaseUrl } from '../management.js';
import { accountEntitlement, reserveHostedService, settleHostedService, usdToMicrousd, reserveAccountResources, requireResource, recordResource, registerStorageObject, removeStorageObject, finishRun, type HostedServiceHold, type ResourceReservation } from '../billing.js';
import { readChunkJson, writeChunkJson } from '../persistence.js';
type Value = any;
const maxBytes = 16 * 1024 * 1024;
const maxReply = 24 * 1024 * 1024;
export interface ImageBlob { account_id: string; object_key: string; sha256: string; bytes: number; content_type: string; kind: 'image' }
export interface RetainedImage { item_id: string; partial_index: number | null; blob: ImageBlob }
export interface ImageBinding { name: string; profile: Value; options: Value; service: Value; allowed_file_ids?: string[] }
interface ImageSlot { partial: number | null; blob?: ImageBlob; width?: number; height?: number; capacity: string; published?: boolean; ref_id?: string }
interface ImageOperation {
  digest: string; response: string; call: string; phase: 'admitted' | 'dispatched' | 'received' | 'complete'; profile: Value;
  hold?: HostedServiceHold; resources?: ResourceReservation; delivery?: ResourceReservation; receipt: string; receipt_attempt: number; status?: number; event_stream?: boolean;
  slots: ImageSlot[]; known?: Value; result?: ToolResult; settled?: boolean;
}
function fail(code: string, status = 400): never { throw new HttpError(status, code, code); }
const optionNames = ['action', 'background', 'input_fidelity', 'input_image_mask', 'model', 'moderation', 'output_compression', 'output_format', 'partial_images', 'quality', 'size'];
function runtime(env: Env): void { if (!String(env.HOSTED_TOOL_RUNTIMES ?? '').split(',').map(v => v.trim()).includes('image_generation')) fail('tool_runtime_unavailable'); }
function declaredCapabilities(c: Value): Value {
  const parameters: Value = {};
  if (c) {
    parameters.output_format = { type: 'enum', values: c.output_formats ?? ['png'] };
    for (const [field, values] of [['size', c.sizes], ['quality', c.qualities], ['input_fidelity', c.input_fidelity], ['moderation', c.moderation]]) if (values?.length) parameters[field] = { type: 'enum', values };
    if (c.transparent) parameters.background = { type: 'enum', values: ['opaque', 'transparent'] };
    if (c.output_compression) parameters.output_compression = { type: 'range', min: 0, max: 100 };
  }
  return { streaming: (c?.partial_images ?? 0) > 0, max_references: c?.max_references ?? 0, mask: c?.mask ?? false, parameters, omit_default_output_format: true };
}
function validateOptions(profile: Value, options: Value): void {
  if (Object.keys(options).some(k => !optionNames.includes(k))) fail('invalid_image_generation_options');
  for (const [key, values] of [['action', ['generate', 'edit', 'auto']], ['background', ['auto', 'opaque', 'transparent']], ['input_fidelity', ['low', 'high']], ['moderation', ['auto', 'low']], ['output_format', ['png', 'jpeg', 'webp']], ['quality', ['auto', 'low', 'medium', 'high', 'xhigh', 'max']]] as [string, string[]][]) if (options[key] != null && !values.includes(options[key])) fail('invalid_image_generation_options');
  if (options.output_compression != null && (!Number.isInteger(options.output_compression) || options.output_compression < 0 || options.output_compression > 100) || options.partial_images != null && (!Number.isInteger(options.partial_images) || options.partial_images < 0 || options.partial_images > 3)) fail('invalid_image_generation_options');
  if (options.background === 'transparent' && options.output_format === 'jpeg') fail('invalid_image_generation_background');
  const caps = profile.capabilities;
  if ((options.partial_images ?? 0) > 0 && (!caps.streaming || profile.declared_contract && options.partial_images > profile.declared_contract.partial_images)) fail('image_generation_streaming_unavailable');
  if (options.action === 'edit' && !caps.max_references) fail('image_generation_edit_unavailable');
  if (options.input_image_mask && !caps.mask) fail('image_generation_mask_unavailable');
  const fields = { ...options }; delete fields.action; delete fields.model; delete fields.partial_images; delete fields.input_image_mask;
  if (!caps.omit_default_output_format) fields.output_format ??= 'png';
  if (profile.declared_contract && options.output_format == null && !profile.declared_contract.output_formats.includes('png')) fail('image_generation_option_unavailable');
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const capability = caps.parameters?.[key];
    if (!capability || capability.type === 'enum' && !capability.values?.includes(value) || capability.type === 'range' && (typeof value !== 'number' || value < capability.min || value > capability.max)) fail('image_generation_option_unavailable');
  }
  if (options.size && options.size !== 'auto') {
    const match = /^(\d+)x(\d+)$/.exec(options.size);
    if (!match || Number(match[1]) < 1 || Number(match[2]) < 1 || Number(match[1]) > 16384 || Number(match[2]) > 16384 || Number(match[1]) * Number(match[2]) > 64 * 1024 * 1024) fail('invalid_image_generation_size');
    if (profile.platform_funded && profile.model === 'bytedance-seed/seedream-5-0-flash' && Math.max(Number(match[1]), Number(match[2])) > 2048) fail('image_generation_size_not_supported');
  }
}
function confirmedImageRejection(profile: Value, status: number | undefined, value: Value): boolean {
  if (profile.api !== 'openrouter' || profile.base_url !== 'https://openrouter.ai/api/v1' || !((status ?? 0) >= 400 || value.type === 'error')) return false;
  const code = value.error?.code;
  if (typeof code === 'string') return /^[a-zA-Z0-9_.:/-]{1,256}$/.test(code);
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0) return false;
  const lexical = numberSource(value.error, 'code') ?? String(code);
  return /^\d+$/.test(lexical) && BigInt(lexical) <= 18446744073709551615n;
}
function knownImageCost(profile: Value, usage: Value): string | undefined {
  if (!profile.platform_funded) return '0';
  const cost = usage?.cost;
  if (cost == null) return profile.model === 'bytedance-seed/seedream-5-0-flash' ? '18000' : undefined;
  if (!['string', 'number'].includes(typeof cost)) fail('image_generation_usage_missing', 502);
  return usdToMicrousd(numberSource(usage, 'cost') ?? String(cost));
}
export async function prepareImageTool(ctx: Pick<ToolContext, 'env' | 'owner' | 'agent'>, tool: Value): Promise<ImageBinding> {
  runtime(ctx.env);
  const service = ctx.agent.tool_services?.image_generation ?? { provider: 'platform' };
  const options: Value = Object.fromEntries(Object.entries(tool).filter(([key]) => key !== 'type'));
  let api = 'openrouter', base = 'https://openrouter.ai/api/v1', funded = true;
  if (service.provider && service.provider !== 'platform') {
    const credential = await ctx.env.DB.prepare('SELECT protocol,base_url FROM provider_keys WHERE account_id=? AND id=?').bind(ctx.owner, service.credential_id ?? '').first<Value>();
    if (!credential) fail('provider_key_not_found', 404);
    if (credential.protocol !== 'openai') fail('image_generation_credential_protocol_mismatch');
    api = service.provider === 'openai_images' ? 'openai' : 'openrouter'; base = normalizeBaseUrl('openai', credential.base_url); funded = false;
  }
  let profiles: Value[] = [];
  if (ctx.env.IMAGE_GENERATION_PROFILE_JSON) {
    let registry: Value; try { registry = parseJson<any>(String(ctx.env.IMAGE_GENERATION_PROFILE_JSON)); } catch { return fail('invalid_image_generation_profiles', 503); }
    if (registry.version !== 1 || !Array.isArray(registry.profiles) || !registry.profiles.length || registry.profiles.length > 64) fail('invalid_image_generation_profiles', 503);
    profiles = registry.profiles;
  }
  const matching = profiles.filter(p => p.api === api && p.base_url === base && p.platform_funded === funded && (!service.model || service.model === p.model) && (!options.model || options.model === p.model || options.model === p.public_model));
  if (matching.length > 1) fail('ambiguous_image_generation_profile');
  let profile = matching[0];
  if (!profile && funded) fail(ctx.env.IMAGE_GENERATION_PROFILE_JSON ? 'image_generation_profile_not_available' : 'image_generation_profile_not_configured', 503);
  if (!profile) {
    const model = service.model ?? options.model;
    if (typeof model !== 'string' || !model) fail('image_byok_model_required');
    if (options.model && options.model !== model) fail('image_generation_model_route_mismatch');
    profile = { api, base_url: base, model, public_model: null, capabilities: declaredCapabilities(service.capabilities), router_endpoint: null, asset_hosts: service.asset_hosts ?? [], price_revision: 'owner-declared-image-v1', reservation_microusd: 0, platform_funded: false, declared_contract: service.capabilities };
  }
  profile = cloneJson(profile);
  if (normalizeBaseUrl('openai', profile.base_url) !== profile.base_url || !profile.model || !profile.price_revision || profile.capabilities?.max_references > 16 || profile.platform_funded && (!Number.isSafeInteger(profile.reservation_microusd) || profile.reservation_microusd <= 0)) fail('invalid_image_generation_profile', 503);
  if (service.asset_hosts?.length) {
    if (service.asset_hosts.some((host: string) => !profile.asset_hosts.includes(host))) fail('image_generation_asset_origin_not_approved');
    profile.asset_hosts = profile.asset_hosts.filter((host: string) => service.asset_hosts.includes(host));
  }
  validateOptions(profile, options);
  return { name: '__agents_image_generation', profile, options, service, allowed_file_ids: tool.allowed_file_ids };
}
export function imageDefinition(binding: ImageBinding): Value {
  return { type: 'function', name: binding.name, description: 'Generate or edit an image using the configured image service. Returns the saved image file ID.', parameters: { type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 32768 }, image_file_ids: { type: 'array', items: { type: 'string' }, maxItems: binding.profile.capabilities.max_references } }, required: ['prompt'], additionalProperties: false } };
}
function fromBase64(value: string): Uint8Array { try { const raw = atob(value); return Uint8Array.from(raw, c => c.charCodeAt(0)); } catch { return fail('invalid_generated_image', 502); } }
function toBase64(bytes: Uint8Array): string { let value = ''; for (let n = 0; n < bytes.length; n += 8192) value += String.fromCharCode(...bytes.subarray(n, n + 8192)); return btoa(value); }
function raster(bytes: Uint8Array): { width: number; height: number; mime: string } {
  if (!bytes.length || bytes.length > maxBytes) fail('image_generation_image_too_large', 502);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, mime = '';
  if (bytes.length >= 33 && bytes[0] === 137 && encoder.encode('PNG\r\n\x1a\n').every((b, i) => bytes[i + 1] === b)) { width = view.getUint32(16); height = view.getUint32(20); mime = 'image/png'; }
  else if (bytes.length >= 30 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') {
    if (view.getUint32(4, true) + 8 > bytes.length) fail('invalid_generated_image', 502);
    const kind = String.fromCharCode(...bytes.subarray(12, 16)); mime = 'image/webp';
    if (kind === 'VP8X') { width = 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16); height = 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16); }
    else if (kind === 'VP8L' && bytes[20] === 47) { const packed = view.getUint32(21, true); width = (packed & 16383) + 1; height = ((packed >>> 14) & 16383) + 1; }
    else if (kind === 'VP8 ' && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42) { width = view.getUint16(26, true) & 16383; height = view.getUint16(28, true) & 16383; }
  } else if (bytes[0] === 255 && bytes[1] === 216) {
    mime = 'image/jpeg'; let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset++] !== 255) break;
      const marker = bytes[offset++]!; if (marker === 255 || marker === 0) continue;
      if ([216, 217].includes(marker)) continue;
      const length = view.getUint16(offset); if (length < 2 || offset + length > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) { height = view.getUint16(offset + 3); width = view.getUint16(offset + 5); break; }
      offset += length;
    }
  }
  if (!mime || !width || !height || width > 16384 || height > 16384 || width * height > 64 * 1024 * 1024) fail('invalid_generated_image', 502);
  return { width, height, mime };
}
async function quota(ctx: ToolContext, operation: string, bytes: number): Promise<void> {
  const { tier } = await accountEntitlement(ctx.env, ctx.owner), limit = { free: 268435456, go: 1073741824, plus: 10737418240, pro: 107374182400 }[tier];
  await ctx.env.DB.prepare('INSERT INTO owner_blob_capacity_holds(account_id,operation_id,bytes,expires_at_ms) SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM owner_blob_capacity_holds WHERE account_id=?1 AND operation_id=?2 AND bytes=?3) OR (SELECT COALESCE(SUM(bytes),0) FROM (SELECT MAX(bytes) bytes FROM space_storage_capacity WHERE account_id=?1 GROUP BY object_key))+?3<=?5 ON CONFLICT(account_id,operation_id) DO UPDATE SET expires_at_ms=MAX(expires_at_ms,excluded.expires_at_ms)').bind(ctx.owner, operation, bytes, Date.now() + 30 * 60 * 1000, limit).run();
  if (!await ctx.env.DB.prepare('SELECT operation_id FROM owner_blob_capacity_holds WHERE account_id=? AND operation_id=? AND bytes=?').bind(ctx.owner, operation, bytes).first()) fail('space_quota_exceeded', 409);
}
async function storeImage(ctx: ToolContext, operation: ImageOperation, key: string, slot: ImageSlot, bytes: Uint8Array): Promise<ImageBlob> {
  const measured = raster(bytes), hash = await sha256hex(bytes);
  if (slot.blob && (slot.blob.sha256 !== hash || slot.blob.bytes !== bytes.length || slot.blob.content_type !== measured.mime)) fail('image_artifact_identity_conflict', 409);
  const existing = await ctx.env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND kind='image' AND status='ready' AND sha256=? AND archive_bytes=? AND content_type=?").bind(ctx.owner, hash, bytes.length, measured.mime).first<{ object_key: string }>();
  slot.blob ??= { account_id: ctx.owner, object_key: existing?.object_key ?? `owner-blobs/${await sha256hex(ctx.owner)}/image/${hash}/${crypto.randomUUID()}`, sha256: hash, bytes: bytes.length, content_type: measured.mime, kind: 'image' };
  slot.width = measured.width; slot.height = measured.height;
  await writeChunkJson(ctx.state.storage, key, operation);
  const blob = slot.blob;
  if (!existing) {
    await ctx.env.DB.prepare("INSERT INTO workspace_blobs(object_key,account_id,sha256,format_version,generation,archive_bytes,logical_bytes,entries,status,lease_until_ms,kind,content_type) VALUES(?,?,?,0,0,?,?,0,'uploading',?,'image',?) ON CONFLICT(object_key) DO NOTHING").bind(blob.object_key, ctx.owner, hash, bytes.length, bytes.length, Date.now() + 1800000, measured.mime).run();
    const event = `image:${operation.call}:artifact:${slot.partial ?? 'final'}:${++operation.receipt_attempt}`;
    await writeChunkJson(ctx.state.storage, key, operation);
    await requireResource(ctx.env, operation.resources!, `${event}:head`, 'r2_operation', 'class_b');
    const head = await ctx.env.WORKSPACES.head(blob.object_key);
    await recordResource(ctx.env, operation.resources!, `${event}:head`, 'r2_operation', 'class_b', 1);
    if (!head) {
      await requireResource(ctx.env, operation.resources!, `${event}:put`, 'r2_operation', 'class_a');
      const object = await ctx.env.WORKSPACES.put(blob.object_key, bytes, { sha256: hash, httpMetadata: { contentType: measured.mime } });
      await recordResource(ctx.env, operation.resources!, `${event}:put`, 'r2_operation', 'class_a', 1);
      if (!object || object.size !== bytes.length) fail('image_artifact_upload_rejected', 503);
    } else if (head.size !== bytes.length || !head.checksums.sha256 || [...new Uint8Array(head.checksums.sha256)].map(byte => byte.toString(16).padStart(2, '0')).join('') !== hash) fail('image_artifact_checksum_mismatch', 503);
    await registerStorageObject(ctx.env, ctx.owner, null, blob.object_key, bytes.length);
    try { await ctx.env.DB.prepare("UPDATE workspace_blobs SET status='ready' WHERE object_key=? AND account_id=? AND status='uploading'").bind(blob.object_key, ctx.owner).run(); }
    catch (error) {
      const winner = await ctx.env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND kind='image' AND status='ready' AND sha256=? AND archive_bytes=? AND content_type=?").bind(ctx.owner, hash, bytes.length, measured.mime).first<{ object_key: string }>();
      if (!winner) throw error;
      blob.object_key = winner.object_key;
    }
  }
  await ctx.env.DB.prepare('INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key,response_id) VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,kind,ref_id) DO NOTHING').bind(ctx.owner, 'response-artifact', slot.ref_id ?? `${operation.response}:${operation.call}:${slot.partial ?? 'result'}`, ctx.sessionId, blob.object_key, operation.response).run();
  await ctx.env.DB.prepare('DELETE FROM owner_blob_capacity_holds WHERE account_id=? AND operation_id=?').bind(ctx.owner, slot.capacity).run();
  await writeChunkJson(ctx.state.storage, key, operation);
  return blob;
}
async function linkFile(ctx: ToolContext, itemId: string, blob: ImageBlob): Promise<string | undefined> {
  const inline = await sha256hex(stringifyJson(['image-link', itemId]));
  const previous = await ctx.env.DB.prepare('SELECT id,status FROM space_files WHERE account_id=? AND inline_key=?').bind(ctx.owner, inline).first<Value>();
  if (previous) return previous.status === 'processed' ? previous.id : undefined;
  const ownerHash = await sha256hex(ctx.owner), spaceId = `space_${ownerHash}`, at = Date.now(), file = `file-${crypto.randomUUID().replaceAll('-', '')}`;
  const { tier } = await accountEntitlement(ctx.env, ctx.owner), limit = { free: 100, go: 1000, plus: 5000, pro: 50000 }[tier];
  await ctx.env.DB.prepare("INSERT INTO spaces(id,account_id,name,created_at_ms,updated_at_ms) VALUES(?,?,'My Space',?,?) ON CONFLICT(account_id) DO NOTHING").bind(spaceId, ctx.owner, at, at).run();
  const space = await ctx.env.DB.prepare('SELECT id FROM spaces WHERE account_id=?').bind(ctx.owner).first<{ id: string }>();
  await ctx.env.DB.prepare("INSERT INTO space_files(id,account_id,space_id,filename,purpose,content_type,object_key,blob_key,bytes,sha256,status,reservation_id,created_at_ms,updated_at_ms,recovery_at_ms,inline_key,upload_outcome,upload_operations) SELECT ?,?,?,?,'user_data',?,?,?,?,?,'processed',?,?,?,?,?,'stored',0 WHERE (SELECT COUNT(*) FROM space_files WHERE account_id=? AND status IN ('uploading','processed','deleting'))<? ON CONFLICT DO NOTHING").bind(file, ctx.owner, space!.id, `${itemId}.${blob.content_type === 'image/jpeg' ? 'jpg' : blob.content_type.split('/')[1]}`, blob.content_type, `space-links/${ownerHash}/${file}`, blob.object_key, blob.bytes, blob.sha256, `image-link:${inline}`, at, at, at, inline, ctx.owner, limit).run();
  const saved = await ctx.env.DB.prepare("SELECT id FROM space_files WHERE account_id=? AND inline_key=? AND status='processed'").bind(ctx.owner, inline).first<{ id: string }>();
  if (!saved) return undefined;
  await ctx.env.DB.prepare("INSERT INTO workspace_blob_refs(account_id,kind,ref_id,object_key) VALUES(?,'space-file',?,?) ON CONFLICT(account_id,kind,ref_id) DO NOTHING").bind(ctx.owner, saved.id, blob.object_key).run();
  return saved.id;
}
async function fileImage(ctx: ToolContext, binding: ImageBinding, fileId: string): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number }> {
  if (binding.allowed_file_ids && !binding.allowed_file_ids.includes(fileId)) fail('image_generation_input_not_declared');
  const file = await ctx.env.DB.prepare("SELECT object_key,blob_key,bytes FROM space_files WHERE account_id=? AND id=? AND status='processed'").bind(ctx.owner, fileId).first<Value>();
  if (!file) fail('file_not_found', 404);
  if (file.bytes > maxBytes) fail('image_generation_input_too_large');
  const resource = await reserveAccountResources(ctx.env, ctx.owner, `image-input:${crypto.randomUUID()}`);
  await requireResource(ctx.env, resource, 'image.input', 'r2_operation', 'class_b');
  const object = await ctx.env.WORKSPACES.get(file.blob_key ?? file.object_key);
  await recordResource(ctx.env, resource, 'image.input', 'r2_operation', 'class_b', 1); await finishRun(ctx.env, resource);
  if (!object) fail('file_not_found', 404);
  const bytes = new Uint8Array(await object.arrayBuffer()); return { bytes, ...raster(bytes) };
}
async function requestBody(ctx: ToolContext, binding: ImageBinding, call: ToolCall): Promise<{ endpoint: string; body: string | FormData }> {
  let args: Value; try { args = parseJson<any>(call.arguments); } catch { return fail('invalid_image_generation_arguments'); }
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !['prompt', 'image_file_ids'].includes(k)) || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.includes('\0') || encoder.encode(args.prompt).length > 32768 || args.image_file_ids != null && (!Array.isArray(args.image_file_ids) || args.image_file_ids.some((v: Value) => typeof v !== 'string'))) fail('invalid_image_generation_arguments');
  const profile = binding.profile, options = binding.options, references = args.image_file_ids ?? [];
  if (references.length > profile.capabilities.max_references || references.length > 16) fail('image_generation_reference_limit');
  const images = await Promise.all(references.map((file: string) => fileImage(ctx, binding, file)));
  const edit = options.action === 'edit' || (options.action !== 'generate' && images.length > 0);
  if (edit && !images.length || !edit && images.length) fail('image_generation_action_mismatch');
  let mask: { bytes: Uint8Array; mime: string; width: number; height: number } | undefined;
  if (options.input_image_mask) {
    if (!edit || !profile.capabilities.mask || profile.api === 'openrouter') fail('image_generation_mask_unavailable');
    const source = options.input_image_mask;
    if (source.file_id && !source.image_url) mask = await fileImage(ctx, binding, source.file_id);
    else if (!source.file_id && typeof source.image_url === 'string' && source.image_url.startsWith('data:image/png;base64,')) { const bytes = fromBase64(source.image_url.slice(22)); mask = { bytes, ...raster(bytes) }; }
    else fail('invalid_image_generation_mask');
    if (mask.mime !== 'image/png' || mask.width !== images[0].width || mask.height !== images[0].height) fail('invalid_image_generation_mask');
  }
  if (images.reduce((total: number, image: Value) => total + image.bytes.length, mask?.bytes.length ?? 0) > maxBytes) fail('image_generation_input_too_large');
  const fields: Value = Object.fromEntries(Object.entries(options).filter(([k, value]) => !['action', 'model', 'input_image_mask', 'partial_images'].includes(k) && value != null));
  if (!profile.capabilities.omit_default_output_format) fields.output_format ??= 'png';
  const body: Value = { model: profile.model, prompt: args.prompt, n: 1 };
  if ((options.partial_images ?? 0) > 0) { body.stream = true; if (profile.api === 'openai') body.partial_images = options.partial_images; }
  if (profile.api === 'openrouter') {
    if (profile.router_endpoint) body.provider = { only: [profile.router_endpoint.provider_tag], allow_fallbacks: false };
    for (const [key, value] of Object.entries(fields)) {
      if (profile.router_endpoint?.passthrough_parameters?.includes(key)) { body.provider.options ??= {}; body.provider.options[profile.router_endpoint.provider_slug] ??= {}; body.provider.options[profile.router_endpoint.provider_slug][key] = value; }
      else body[key] = value;
    }
    if (images.length) body.input_references = images.map((image: Value) => ({ type: 'image_url', image_url: { url: `data:${image.mime};base64,${toBase64(image.bytes)}` } }));
    return { endpoint: `${profile.base_url}/images`, body: stringifyJson(body) };
  }
  if (!edit) return { endpoint: `${profile.base_url}/images/generations`, body: stringifyJson({ ...body, ...fields }) };
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...body, ...fields })) form.set(key, String(value));
  for (const [index, image] of images.entries()) form.append('image[]', new Blob([image.bytes], { type: image.mime }), `image-${index}.${image.mime.split('/')[1]}`);
  if (mask) form.set('mask', new Blob([mask.bytes], { type: mask.mime }), 'mask.png');
  return { endpoint: `${profile.base_url}/images/edits`, body: form };
}
async function retainedBody(ctx: ToolContext, operation: ImageOperation, key: string, raw: string, sequence: number): Promise<string> {
  const bytes = encoder.encode(raw), sha = await sha256hex(bytes), objectKey = `${operation.receipt}/${sequence}-${sha}`;
  const frame: Value = { key: objectKey, sha256: sha, bytes: bytes.length, sequence, status: operation.status, event_stream: operation.event_stream };
  const frames: Value[] = (operation as Value).frames ??= [];
  if (!frames.some(f => f.sequence === sequence)) frames.push(frame);
  await writeChunkJson(ctx.state.storage, key, operation);
  const event = `image.receipt:${sequence}:${++operation.receipt_attempt}`;
  await writeChunkJson(ctx.state.storage, key, operation);
  const ciphertext = await seal(ctx.env.DATA_ENCRYPTION_KEY, `image-provider:${ctx.owner}:${operation.call}:${sequence}:${sha}`, bytes);
  await ctx.env.DB.prepare('INSERT INTO provider_response_frames(account_id,operation_id,receipt_id,descriptor_json,storage_bytes) VALUES(?,?,?,?,?) ON CONFLICT(account_id,operation_id,receipt_id) DO NOTHING').bind(ctx.owner, operation.call, sha, stringifyJson(frame), encoder.encode(ciphertext).length).run();
  await requireResource(ctx.env, operation.resources!, event, 'r2_operation', 'class_a');
  await ctx.env.WORKSPACES.put(objectKey, ciphertext, { httpMetadata: { contentType: 'application/octet-stream' } });
  await recordResource(ctx.env, operation.resources!, event, 'r2_operation', 'class_a', 1);
  await registerStorageObject(ctx.env, ctx.owner, null, objectKey, encoder.encode(ciphertext).length);
  operation.phase = 'received'; await writeChunkJson(ctx.state.storage, key, operation);
  return raw;
}
async function sourceBytes(ctx: ToolContext, operation: ImageOperation, value: Value): Promise<Uint8Array> {
  if (typeof value.b64_json === 'string') return fromBase64(value.b64_json);
  if (typeof value.url !== 'string') fail('image_generation_protocol_error', 502);
  let url: URL; try { url = new URL(value.url); } catch { return fail('invalid_image_generation_asset', 502); }
  if (url.protocol !== 'https:' || url.port && url.port !== '443' || url.username || url.password || !operation.profile.asset_hosts?.includes(url.hostname)) fail('image_generation_asset_origin_denied', 502);
  const event = `image.asset:${++operation.receipt_attempt}`;
  await requireResource(ctx.env, operation.resources!, event, 'worker', 'wall_ms');
  const started = Date.now();
  const response = await fetch(url, { redirect: 'manual', signal: ctx.signal ?? AbortSignal.timeout(120000) });
  await recordResource(ctx.env, operation.resources!, event, 'worker', 'wall_ms', Date.now() - started);
  if (!response.ok) fail('image_generation_asset_download_failed', 502);
  return boundedBytes(response, maxBytes);
}
async function boundedBytes(response: Response, maximum: number): Promise<Uint8Array> {
  if (!response.body) fail('image_generation_protocol_error', 502);
  const reader = response.body.getReader(), parts: Uint8Array[] = []; let length = 0;
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; length += value.length; if (length > maximum) { await reader.cancel(); fail('image_generation_response_too_large', 502); } parts.push(value); } }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; } return bytes;
}
async function finishKnownImageResources(ctx: ToolContext, operation: ImageOperation): Promise<void> {
  if (!operation.resources) return;
  const measured = await ctx.env.DB.prepare("SELECT COUNT(*) total,COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) pending FROM resource_observations WHERE run_id=? AND account_id=?").bind(operation.resources.id, ctx.owner).first<{ total: number; pending: number }>();
  if (measured?.total && measured.pending === 0) await finishRun(ctx.env, operation.resources);
}
async function executeImageInner(ctx: ToolContext, binding: ImageBinding, call: ToolCall, responseId: string, onPartial?: (event: Value) => Promise<void>): Promise<ToolResult> {
  const callId = call.call_id ?? call.id; if (!callId) fail('invalid_image_generation_operation');
  const identity = operationIdentity(ctx, call, 'call'), key = `typescript:image-operation:v1:${await sha256hex(identity)}`;
  const digest = await sha256hex(stringifyJson([ctx.owner, ctx.sessionId, identity, binding, call.arguments]));
  let operation = await readChunkJson<ImageOperation>(ctx.state.storage, key);
  if (operation && operation.digest !== digest) fail('hosted_image_operation_conflict', 409);
  if (operation?.result) { await finishKnownImageResources(ctx, operation); return operation.result; }
  const itemId = `ig_${(await sha256hex(identity)).slice(0, 48)}`;
  let request: Awaited<ReturnType<typeof requestBody>> | undefined;
  if (!operation || operation.phase === 'admitted') request = await requestBody(ctx, binding, call);
  if (!operation) {
    operation = { digest, response: responseId, call: identity, phase: 'admitted', profile: binding.profile, receipt: `provider-responses/${await sha256hex(ctx.owner)}/${await sha256hex(identity)}`, receipt_attempt: 0, slots: [{ partial: null, capacity: `image:${identity}:final` }, ...Array.from({ length: binding.options.partial_images ?? 0 }, (_, partial) => ({ partial, capacity: `image:${identity}:partial:${partial}` }))] };
    await writeChunkJson(ctx.state.storage, key, operation);
  }
  if (operation.phase === 'admitted') {
    for (const slot of operation.slots) await quota(ctx, slot.capacity, maxBytes);
    operation.hold ??= await reserveHostedService(ctx.env, ctx.owner, ctx.sessionId, identity, operation.profile.reservation_microusd, operation.profile.platform_funded, { service: 'image_generation', revision: operation.profile.price_revision, unit: 'generated_image', requestDigest: digest });
    operation.resources ??= await reserveAccountResources(ctx.env, ctx.owner, `image-resource:${await sha256hex(identity)}`);
    operation.delivery ??= await reserveAccountResources(ctx.env, ctx.owner, `image-delivery:${await sha256hex(identity)}`);
    const { tier } = await accountEntitlement(ctx.env, ctx.owner), receiptLimit = { free: 268435456, go: 1073741824, plus: 10737418240, pro: 107374182400 }[tier];
    const receiptCapacity = Math.ceil((maxReply + 29) * 4 / 3) * operation.slots.length;
    await ctx.env.DB.prepare("INSERT INTO provider_response_operations(account_id,operation_id,session_id,response_id,max_frames,capacity_bytes,state,updated_at_ms) SELECT ?,?,?,?,? ,?,'reserved',? WHERE (SELECT COALESCE(SUM(capacity_bytes),0) FROM provider_response_operations WHERE account_id=? AND state!='released')+?<=? ON CONFLICT(account_id,operation_id) DO NOTHING").bind(ctx.owner, identity, ctx.sessionId, responseId, operation.slots.length, receiptCapacity, Date.now(), ctx.owner, receiptCapacity, receiptLimit).run();
    if (!await ctx.env.DB.prepare("SELECT operation_id FROM provider_response_operations WHERE account_id=? AND operation_id=? AND state='reserved'").bind(ctx.owner, identity).first()) fail('provider_response_capacity_exceeded', 409);
    await writeChunkJson(ctx.state.storage, key, operation);
  }
  const active = operation;
  async function applyFrame(raw: string): Promise<boolean> {
    let value: Value; try { value = parseJson<any>(raw); } catch { return fail('image_generation_protocol_error', 502); }
    if (confirmedImageRejection(active.profile, active.status, value)) { active.known = { id: value.id ?? null, confirmed_no_charge: true }; await writeChunkJson(ctx.state.storage, key, active); fail('image_generation_upstream_error', 502); }
    const partial = value.type === 'image_generation.partial_image';
    if (partial) {
      const index = value.partial_image_index;
      if (!Number.isInteger(index) || index < 0 || index >= (binding.options.partial_images ?? 0)) fail('image_generation_protocol_error', 502);
      const slot = active.slots[index + 1]!;
      const bytes = await sourceBytes(ctx, active, value), blob = await storeImage(ctx, active, key, slot, bytes);
      if (!slot.published) { await onPartial?.({ type: 'response.image_generation_call.partial_image', item_id: itemId, partial_image_index: index, partial_image_b64: null, _image_blob: blob, _image_delivery: active.delivery }); slot.published = true; await writeChunkJson(ctx.state.storage, key, active); }
      return false;
    }
    if (value.type && value.type !== 'image_generation.completed') fail('image_generation_upstream_error', 502);
    if (active.status && (active.status < 200 || active.status >= 300)) fail('image_generation_upstream_error', 502);
    const data = value.type === 'image_generation.completed' ? value : value.data?.length === 1 ? value.data[0] : undefined;
    if (!data) fail('image_generation_protocol_error', 502);
    active.known = { id: value.id ?? null, provider_completed: typeof data.b64_json === 'string' && data.b64_json.length > 0 || typeof data.url === 'string' && data.url.length > 0, usage: value.usage ?? null, revised_prompt: data.revised_prompt ?? null, background: value.background ?? binding.options.background ?? null, quality: value.quality ?? binding.options.quality ?? null, size: value.size ?? binding.options.size ?? null, output_format: value.output_format ?? binding.options.output_format ?? null };
    await writeChunkJson(ctx.state.storage, key, active);
    const bytes = await sourceBytes(ctx, active, data), measured = raster(bytes), expected = binding.options.output_format;
    if (expected && measured.mime !== `image/${expected}`) fail('image_generation_format_mismatch', 502);
    if (binding.options.size && binding.options.size !== 'auto' && `${measured.width}x${measured.height}` !== binding.options.size) fail('image_generation_output_mismatch', 502);
    if (data.media_type && data.media_type.toLowerCase() !== measured.mime) fail('image_generation_format_mismatch', 502);
    const blob = await storeImage(ctx, active, key, active.slots[0]!, bytes);
    active.known.output_format ??= measured.mime.split('/')[1];
    const cost = knownImageCost(active.profile, active.known.usage);
    if (cost === undefined) fail('image_generation_usage_missing', 502);
    await settleHostedService(ctx.env, active.hold!, cost!, 'upstream', active.known.id ?? undefined); active.settled = true;
    const fileId = await linkFile(ctx, itemId, blob);
    const item = { id: itemId, type: 'image_generation_call', status: 'completed', result: null, output_format: active.known.output_format, background: active.known.background, quality: active.known.quality, size: active.known.size, revised_prompt: active.known.revised_prompt, _image_blob: blob, _image_delivery: active.delivery };
    active.result = { output: stringifyJson({ type: 'image_generation', item_id: itemId, status: 'completed', ...(fileId ? { file_id: fileId } : { file_link_pending: true }) }), items: [item] };
    active.phase = 'complete'; await writeChunkJson(ctx.state.storage, key, active);
    for (const slot of active.slots) await ctx.env.DB.prepare('DELETE FROM owner_blob_capacity_holds WHERE account_id=? AND operation_id=?').bind(ctx.owner, slot.capacity).run();
    await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='diagnostic',expires_at_ms=?,updated_at_ms=? WHERE account_id=? AND operation_id=? AND state IN ('reserved','recovery')").bind(Date.now() + 7 * 86400000, Date.now(), ctx.owner, identity).run();
    await finishRun(ctx.env, active.resources!);
    return true;
  }
  try {
    if (active.phase !== 'admitted') {
      for (const frame of ((active as Value).frames ?? []) as Value[]) {
        const event = `image.recover:${++active.receipt_attempt}`; await writeChunkJson(ctx.state.storage, key, active);
        await requireResource(ctx.env, active.resources!, event, 'r2_operation', 'class_b');
        const object = await ctx.env.WORKSPACES.get(frame.key);
        await recordResource(ctx.env, active.resources!, event, 'r2_operation', 'class_b', 1);
        if (object && await applyFrame(await unseal(ctx.env.DATA_ENCRYPTION_KEY, `image-provider:${ctx.owner}:${active.call}:${frame.sequence}:${frame.sha256}`, await object.text()))) return active.result!;
      }
      fail('image_provider_outcome_unknown', 502);
    }
    let apiKey: string;
    if (binding.service.provider && binding.service.provider !== 'platform') apiKey = (await providerCredential(ctx.env, ctx.owner, binding.service.credential_id)).api_key;
    else { if (!ctx.env.OPENROUTER_API_KEY) fail('image_generation_credentials_unavailable', 503); apiKey = ctx.env.OPENROUTER_API_KEY; }
    active.phase = 'dispatched'; await writeChunkJson(ctx.state.storage, key, active);
    const headers = new Headers({ Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': identity, 'X-Client-Request-Id': identity });
    if (typeof request!.body === 'string') headers.set('Content-Type', 'application/json');
    TraceContext.parse((ctx as ToolContext & { traceparent?: string }).traceparent)?.inject(headers);
    const response = await fetch(request!.endpoint, { method: 'POST', headers, body: request!.body, redirect: 'manual', signal: ctx.signal ?? AbortSignal.timeout(300000) });
    active.status = response.status; active.event_stream = response.headers.get('Content-Type')?.toLowerCase().includes('text/event-stream') ?? false;
    await writeChunkJson(ctx.state.storage, key, active);
    if (!active.event_stream) {
      const bytes = await boundedBytes(response, maxReply), raw = new TextDecoder().decode(bytes);
      await retainedBody(ctx, active, key, raw, 0); await applyFrame(raw);
    } else {
      if (!response.body) fail('image_generation_protocol_error', 502);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader(); let buffer = '', length = 0, sequence = 0, complete = false;
      try { while (!complete) { const { value, done } = await reader.read(); if (done) break; length += encoder.encode(value).length; if (length > 4 * maxReply) fail('image_generation_response_too_large', 502); buffer += value.replaceAll('\r\n', '\n'); let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, split); buffer = buffer.slice(split + 2); const raw = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'); if (!raw || raw === '[DONE]') continue; if (encoder.encode(raw).length > maxReply || sequence >= active.slots.length) fail('image_generation_response_too_large', 502); await retainedBody(ctx, active, key, raw, sequence++); complete = await applyFrame(raw); if (complete) { await reader.cancel(); break; } }
      } } finally { reader.releaseLock(); }
      if (!complete) fail('image_provider_outcome_unknown', 502);
    }
    return active.result!;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'image_provider_outcome_unknown';
    emit('tool.image_generation.failed', { session_id: ctx.sessionId, response_id: responseId, operation_id: identity, phase: active.phase, error_code: code, upstream_status: active.status, receipt_count: (active as Value).frames?.length ?? 0 });
    if (active.phase === 'complete') throw error;
    if (!active.settled && active.hold && (active.known?.confirmed_no_charge || active.known?.provider_completed)) {
      const cost = active.known.confirmed_no_charge ? '0' : knownImageCost(active.profile, active.known.usage);
      if (cost !== undefined) { await settleHostedService(ctx.env, active.hold, cost, 'upstream', active.known.id ?? undefined, active.known.confirmed_no_charge ? 0 : 1); active.settled = true; await writeChunkJson(ctx.state.storage, key, active); }
    }
    for (const slot of active.slots) await ctx.env.DB.prepare('DELETE FROM owner_blob_capacity_holds WHERE account_id=? AND operation_id=?').bind(ctx.owner, slot.capacity).run();
    active.result = { output: stringifyJson({ type: 'image_generation', item_id: itemId, status: 'failed', error: code, outcome_unknown: !active.settled && !active.known?.usage, recoverable: !!(active as Value).frames?.length }), items: [{ id: itemId, type: 'image_generation_call', status: 'failed', result: null, _image_delivery: active.delivery }] };
    await writeChunkJson(ctx.state.storage, key, active);
    if (active.known?.confirmed_no_charge) await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='diagnostic',expires_at_ms=?,updated_at_ms=? WHERE account_id=? AND operation_id=? AND state='reserved'").bind(Date.now() + 7 * 86400000, Date.now(), ctx.owner, identity).run();
    else await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='recovery',updated_at_ms=? WHERE account_id=? AND operation_id=? AND state='reserved'").bind(Date.now(), ctx.owner, identity).run();
    await finishKnownImageResources(ctx, active);
    return active.result;
  }
}
async function readImage(env: Env, owner: string, blob: ImageBlob, resources: ResourceReservation, event: string, verifyRaster = false): Promise<string> {
  if (blob.account_id !== owner || !await env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND sha256=? AND archive_bytes=? AND content_type=? AND kind='image' AND status='ready'").bind(owner, blob.object_key, blob.sha256, blob.bytes, blob.content_type).first()) fail('image_artifact_unavailable', 503);
  await requireResource(env, resources, event, 'r2_operation', 'class_b');
  const object = await env.WORKSPACES.get(blob.object_key);
  await recordResource(env, resources, event, 'r2_operation', 'class_b', 1);
  if (!object) fail('image_artifact_unavailable', 503);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.length !== blob.bytes || await sha256hex(bytes) !== blob.sha256) fail('image_artifact_checksum_mismatch', 503);
  if (verifyRaster && raster(bytes).mime !== blob.content_type) fail('image_artifact_format_mismatch');
  return toBase64(bytes);
}
// Original Responses store their immutable image identities outside output/events.
// Resolve only wire locations: arbitrary client tool JSON is never an image read.
async function hydrateRetainedImages(env: Env, owner: string, value: Value, images: RetainedImage[]): Promise<Value> {
  const copy = cloneJson(value);
  const locations: { value: Value; field: string; item: string; partial: number | null }[] = [];
  function locate(current: Value): void {
    if (!current || typeof current !== 'object') return;
    if (current.type === 'image_generation_call' && current.status === 'completed' && current.result == null && typeof current.id === 'string') locations.push({ value: current, field: 'result', item: current.id, partial: null });
    if (current.type === 'response.image_generation_call.partial_image' && current.partial_image_b64 == null && typeof current.item_id === 'string' && Number.isInteger(current.partial_image_index) && current.partial_image_index >= 0 && current.partial_image_index <= 255) locations.push({ value: current, field: 'partial_image_b64', item: current.item_id, partial: current.partial_image_index });
    if (current.type?.startsWith('response.')) { locate(current.response); locate(current.item); }
    if (current.object === 'response') for (const item of current.output ?? []) locate(item);
    if (current.object === 'list') for (const item of current.data ?? []) locate(item);
  }
  locate(copy);
  if (!locations.length) return copy;
  try {
    let bytes = encoder.encode(stringifyJson(copy)).length;
    for (const location of locations) {
      const blob = images.find(image => image.item_id === location.item && image.partial_index === location.partial)?.blob;
      const prefix = blob && `owner-blobs/${await sha256hex(owner)}/image/${blob.sha256}/`;
      const suffix = prefix && blob!.object_key.startsWith(prefix) ? blob!.object_key.slice(prefix.length) : '';
      if (!blob || blob.kind !== 'image' || blob.account_id !== owner || !/^[0-9a-f]{64}$/.test(blob.sha256) || blob.bytes <= 0 || blob.bytes > maxBytes || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.content_type) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(suffix)) fail('invalid_owned_image_blob');
      bytes += 4 * Math.ceil(blob.bytes / 3);
    }
    if (bytes > 32 * 1024 * 1024) fail('image_projection_limit');
    for (const location of locations) {
      const blob = images.find(image => image.item_id === location.item && image.partial_index === location.partial)!.blob;
      const resources = await reserveAccountResources(env, owner, `image-observation:${crypto.randomUUID()}`);
      try {
        location.value[location.field] = await readImage(env, owner, blob, resources, `image.read:${crypto.randomUUID()}`, true);
      } finally { await finishRun(env, resources); }
    }
    return copy;
  } catch (error) {
    emit('image.projection_failed', { owner_id: owner, error_code: error instanceof HttpError ? error.code : 'image_projection_failed' });
    const code = error instanceof HttpError ? error.code : error instanceof Error ? error.message : String(error);
    if (['budget_exceeded', 'insufficient_credits', 'resource_reservation_required'].some(value => code.split(/[^A-Za-z0-9_]+/).includes(value))) throw new HttpError(402, 'insufficient_credits', 'Insufficient credits; add credit before starting another run');
    throw new HttpError(500, 'internal_error', 'The request could not be completed', { agents_error_code: 'dynamic_context_admission_failed' });
  }
}
export async function hydrateImageItems(env: Env, owner: string, items: Value[], options: { original?: boolean; retained?: RetainedImage[] } = {}): Promise<Value[]> {
  if (!items.some(item => item?._image_blob || item?._image_delivery)) return options.retained
    ? (await hydrateRetainedImages(env, owner, { object: 'list', data: items }, options.retained)).data : cloneJson(items);
  let fresh: ResourceReservation | undefined;
  const output: Value[] = [];
  for (const item of items) {
    const copy = cloneJson(item);
    if (copy._image_blob) {
      const prepaid = options.original ? copy._image_delivery as ResourceReservation | undefined : undefined;
      if (prepaid && prepaid.owner !== owner) fail('image_delivery_owner_mismatch', 403);
      const resources = prepaid ?? (fresh ??= await reserveAccountResources(env, owner, `image-read:${crypto.randomUUID()}`));
      copy.result = await readImage(env, owner, copy._image_blob, resources, `${prepaid ? 'image.original' : 'image.read'}:${crypto.randomUUID()}`);
    }
    delete copy._image_blob; delete copy._image_delivery; output.push(copy);
  }
  if (fresh) await finishRun(env, fresh);
  return options.retained ? (await hydrateRetainedImages(env, owner, { object: 'list', data: output }, options.retained)).data : output;
}
export async function hydrateImageEvent(env: Env, owner: string, event: Value, options: { original?: boolean; retained?: RetainedImage[] } = {}): Promise<Value> {
  const copy = cloneJson(event);
  if (copy.item) copy.item = (await hydrateImageItems(env, owner, [copy.item], options))[0];
  if (copy.response?.output) copy.response.output = await hydrateImageItems(env, owner, copy.response.output, options);
  if (copy._image_blob) {
    const prepaid = options.original ? copy._image_delivery as ResourceReservation | undefined : undefined;
    if (prepaid && prepaid.owner !== owner) fail('image_delivery_owner_mismatch', 403);
    const resources = prepaid ?? await reserveAccountResources(env, owner, `image-preview:${crypto.randomUUID()}`);
    copy.partial_image_b64 = await readImage(env, owner, copy._image_blob, resources, `${prepaid ? 'image.original' : 'image.preview'}:${crypto.randomUUID()}`);
    if (!prepaid) await finishRun(env, resources);
  }
  delete copy._image_blob; delete copy._image_delivery;
  return options.retained ? hydrateRetainedImages(env, owner, copy, options.retained) : copy;
}
export async function finishImageDeliveries(env: Env, owner: string, items: Value[]): Promise<void> {
  const resources = new Map<string, ResourceReservation>();
  for (const item of items) if (item?._image_delivery) {
    const hold = item._image_delivery as ResourceReservation;
    if (hold.owner !== owner) fail('image_delivery_owner_mismatch', 403);
    resources.set(hold.id, hold);
  }
  for (const hold of resources.values()) {
    const observed = await env.DB.prepare('SELECT COUNT(*) AS count FROM resource_observations WHERE run_id=? AND account_id=?').bind(hold.id, owner).first<{ count: number }>();
    if (observed?.count) await finishRun(env, hold);
    else await env.DB.prepare("UPDATE usage_reservations SET state='released',updated_at=? WHERE id=? AND account_id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?) AND NOT EXISTS(SELECT 1 FROM resource_observations WHERE run_id=?)").bind(seconds(), hold.id, owner, hold.id, hold.id).run();
  }
}
export async function cleanupImageReceipts(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM workspace_blob_refs WHERE rowid IN (SELECT rowid FROM workspace_blob_refs WHERE kind='image-delivery' AND lease_until_ms<=? ORDER BY lease_until_ms,rowid LIMIT 64)").bind(Date.now()).run();
  const operations = await env.DB.prepare("SELECT account_id,operation_id FROM provider_response_operations WHERE state IN ('diagnostic','deleting') AND expires_at_ms<=? LIMIT 20").bind(Date.now()).all<{ account_id: string; operation_id: string }>();
  for (const operation of operations.results) {
    const frames = await env.DB.prepare('SELECT receipt_id,descriptor_json FROM provider_response_frames WHERE account_id=? AND operation_id=? AND deleted=0').bind(operation.account_id, operation.operation_id).all<{ receipt_id: string; descriptor_json: string }>();
    const entries: { id: string; keys: string[] }[] = [];
    const nativePrefix = `provider-responses/${await sha256hex(operation.account_id)}/${await sha256hex(operation.operation_id)}/`;
    for (const frame of frames.results) {
      const descriptor = parseJson<Value>(frame.descriptor_json);
      if (typeof descriptor.key === 'string' && descriptor.key.startsWith(nativePrefix)) entries.push({ id: frame.receipt_id, keys: [descriptor.key] });
      else {
        const base = await legacyReceiptBase(operation.account_id, operation.operation_id, descriptor);
        entries.push({ id: frame.receipt_id, keys: Array.from({ length: descriptor.chunks }, (_, index) => `${base}/${String(index).padStart(2, '0')}`) });
      }
    }
    const resources = await reserveAccountResources(env, operation.account_id, `image-receipt-gc:${crypto.randomUUID()}`);
    await env.DB.prepare("UPDATE provider_response_operations SET state='deleting' WHERE account_id=? AND operation_id=? AND state='diagnostic'").bind(operation.account_id, operation.operation_id).run();
    for (const frame of entries) {
      for (const [index, key] of frame.keys.entries()) {
        const event = `receipt.gc:${frame.id}:${index}:head`;
        await requireResource(env, resources, event, 'r2_operation', 'class_b');
        const object = await env.WORKSPACES.head(key);
        await recordResource(env, resources, event, 'r2_operation', 'class_b', 1);
        if (object) await registerStorageObject(env, operation.account_id, null, key, object.size, object.uploaded.getTime());
        await env.WORKSPACES.delete(key);
        await removeStorageObject(env, key);
      }
      await env.DB.prepare('UPDATE provider_response_frames SET deleted=1 WHERE account_id=? AND operation_id=? AND receipt_id=? AND deleted=0').bind(operation.account_id, operation.operation_id, frame.id).run();
    }
    await env.DB.prepare("UPDATE provider_response_operations SET state='released',capacity_bytes=0,expires_at_ms=NULL,updated_at_ms=? WHERE account_id=? AND operation_id=? AND state='deleting' AND NOT EXISTS(SELECT 1 FROM provider_response_frames WHERE account_id=? AND operation_id=? AND deleted=0)").bind(Date.now(), operation.account_id, operation.operation_id, operation.account_id, operation.operation_id).run();
    await finishImageDeliveries(env, operation.account_id, [{ _image_delivery: resources }]);
  }
}
export async function finalizeImageDelivery(env: Env, owner: string, responseId: string, stored: boolean, terminalAt = Date.now()): Promise<void> {
  if (stored) return;
  const rows = await env.DB.prepare("SELECT ref_id,object_key FROM workspace_blob_refs WHERE account_id=? AND response_id=? AND kind='response-artifact'").bind(owner, responseId).all<{ ref_id: string; object_key: string }>();
  if (!rows.results.length) return;
  const statements: D1PreparedStatement[] = [];
  for (const row of rows.results) statements.push(env.DB.prepare("INSERT INTO workspace_blob_refs(account_id,kind,ref_id,object_key,response_id,lease_until_ms) VALUES(?,'image-delivery',?,?,?,?) ON CONFLICT(account_id,kind,ref_id) DO NOTHING").bind(owner, `delivery:${await sha256hex(row.ref_id)}`, row.object_key, responseId, terminalAt + 3600000));
  statements.push(env.DB.prepare("DELETE FROM workspace_blob_refs WHERE account_id=? AND response_id=? AND kind='response-artifact'").bind(owner, responseId));
  await env.DB.batch(statements);
}

export async function executeImage(ctx: ToolContext, binding: ImageBinding, call: ToolCall, responseId: string, onPartial?: (event: Value) => Promise<void>): Promise<ToolResult> {
  if (ctx.responseId && ctx.responseId !== responseId) fail('hosted_image_operation_conflict', 409);
  ctx = { ...ctx, responseId };
  const execution = (ctx as ToolContext & { legacyExecutionId?: string }).legacyExecutionId ?? operationIdentity(ctx, call, 'call');
  if (execution) { const recovered = await recoverLegacyImage(ctx, execution, responseId, onPartial); if (recovered) return recovered; }
  const trace = TraceContext.parse((ctx as ToolContext & { traceparent?: string }).traceparent)?.child();
  const context = trace ? { ...ctx, traceparent: trace.traceparent() } : ctx;
  return traced('tool.image_generation', trace, () => executeImageInner(context, binding, call, responseId, onPartial));
}
export async function recoverLegacyImage(ctx: ToolContext, executionId: string, responseId: string, onPartial?: (event: Value) => Promise<void>, inheritedResources?: ResourceReservation): Promise<ToolResult | undefined> {
  const sourceKey = `hosted:image:${executionId}`, source = await readChunkJson<Value>(ctx.state.storage, sourceKey);
  if (!source) return undefined;
  const sourceDigest = await sha256hex(canonicalJson(source)), bridgeKey = `typescript:image-legacy:v1:${await sha256hex(executionId)}`;
  let operation = await readChunkJson<ImageOperation & { legacy_source_digest: string; legacy_usage?: { cost: string; quantity: number; requestId?: string } }>(ctx.state.storage, bridgeKey);
  if (operation && (operation.legacy_source_digest !== sourceDigest || operation.response !== responseId)) fail('hosted_image_operation_conflict', 409);
  if (operation?.result) { if ((operation as Value).legacy_resources_owned && operation.resources) await finishRun(ctx.env, operation.resources); return operation.result; }
  if (!source.profile || !Array.isArray(source.slots) || !source.slots.length || source.slots.length > 4 || !/^[0-9a-f]{64}$/.test(source.digest)) fail('hosted_image_operation_corrupt', 409);
  if (source.hold && (source.hold.request_digest !== source.digest || source.hold.admitted_at_ms !== source.admitted_at_ms || source.hold.budget.platform_funded !== source.profile.platform_funded || source.hold.budget.price_revision !== source.profile.price_revision)) fail('tool_service_hold_identity_conflict', 409);
  const hold = await restoreLegacyImageHold(ctx, executionId, source.hold);
  const itemId = `hosted_${await sha256hex(executionId)}`;
  if (!operation) {
    const slots: ImageSlot[] = [];
    for (const slot of source.slots) {
      const artifact = slot.partial == null ? `${itemId}:result` : `${itemId}:partial:${slot.partial}`;
      const blob = slot.blob ?? slot.candidate?.blob;
      if (blob && (blob.account_id !== ctx.owner || blob.kind !== 'image' || !/^[0-9a-f]{64}$/.test(blob.sha256) || blob.bytes > maxBytes || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.content_type))) fail('image_artifact_identity_conflict', 409);
      slots.push({ partial: slot.partial, capacity: slot.capacity_key, ...(blob ? { blob: cloneJson(blob) } : {}), width: slot.candidate?.width, height: slot.candidate?.height, published: slot.published, ref_id: `image:${await sha256hex(stringifyJson([responseId, artifact]))}` });
    }
    operation = { digest: source.digest, legacy_source_digest: sourceDigest, response: responseId, call: executionId, phase: source.dispatched ? 'dispatched' : 'admitted', profile: cloneJson(source.profile), hold, receipt: '', receipt_attempt: source.provider_io_attempt ?? 0, slots, known: cloneJson(source.known), settled: source.settled };
    await writeChunkJson(ctx.state.storage, bridgeKey, operation);
  }
  const saved = operation;
  async function resources(): Promise<ResourceReservation> {
    if (saved.resources) return saved.resources;
    if (inheritedResources) saved.resources = inheritedResources;
    else {
      const runId = (ctx as ToolContext & { runId?: string }).runId;
      const existing = runId ? await ctx.env.DB.prepare("SELECT CAST(reserved_microusd AS TEXT) AS amount FROM usage_reservations WHERE id=? AND account_id=? AND session_id=? AND state='reserved' AND idempotency_key LIKE 'run:%'").bind(runId, ctx.owner, ctx.sessionId).first<{ amount: string }>() : null;
      saved.resources = existing ? { id: runId!, owner: ctx.owner, sessionId: ctx.sessionId, runId: runId!, reservedMicrousd: existing.amount, resourcePricingJson: ctx.env.RESOURCE_PRICING_JSON } : await reserveAccountResources(ctx.env, ctx.owner, `legacy-image-recovery:${await sha256hex(executionId)}`);
      (saved as Value).legacy_resources_owned = !existing;
    }
    if (saved.resources.owner !== ctx.owner || saved.resources.sessionId !== null && saved.resources.sessionId !== ctx.sessionId) fail('image_resource_owner_mismatch', 409);
    await writeChunkJson(ctx.state.storage, bridgeKey, saved); return saved.resources;
  }
  async function bindSlot(slot: ImageSlot): Promise<void> {
    const blob = slot.blob;
    if (!blob || !await ctx.env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND kind='image' AND status='ready' AND archive_bytes=? AND sha256=? AND content_type=?").bind(ctx.owner, blob.object_key, blob.bytes, blob.sha256, blob.content_type).first()) fail('image_artifact_unavailable', 503);
    await ctx.env.DB.prepare("INSERT INTO workspace_blob_refs(account_id,kind,ref_id,session_id,object_key,response_id) VALUES(?,'response-artifact',?,?,?,?) ON CONFLICT(account_id,kind,ref_id) DO NOTHING").bind(ctx.owner, slot.ref_id!, ctx.sessionId, blob.object_key, responseId).run();
  }
  let final: Value | undefined;
  let finalReady = !source.failure && source.result?.status !== 'failed' && source.slots[0].blob && await ctx.env.DB.prepare("SELECT object_key FROM workspace_blobs WHERE account_id=? AND object_key=? AND status='ready' AND kind='image'").bind(ctx.owner, source.slots[0].blob.object_key).first();
  let failure: string | undefined;
  try {
    if (!source.dispatched && !source.result) {
      if (saved.hold) await ctx.env.DB.prepare("UPDATE usage_reservations SET state='released',updated_at=? WHERE id=? AND account_id=? AND state='reserved' AND NOT EXISTS(SELECT 1 FROM usage_ledger WHERE reservation_id=?)").bind(seconds(), saved.hold.id, ctx.owner, saved.hold.id).run();
      failure = source.failure ?? 'image_cancelled';
    }
    if (source.dispatched && !finalReady && !source.failure && source.result?.status !== 'failed') {
      for (const retained of source.provider_replies ?? []) {
        const meter = await resources(); saved.receipt_attempt++;
        await writeChunkJson(ctx.state.storage, bridgeKey, saved);
        const frame = await readLegacyImageReceipt(ctx, executionId, retained.receipt, meter, saved.receipt_attempt, retained.sequence);
        if (retained.receipt.meta.status < 200 || retained.receipt.meta.status >= 300 || frame.type === 'error') {
          if (confirmedImageRejection(saved.profile, retained.receipt.meta.status, frame)) { saved.legacy_usage = { cost: '0', quantity: 0, requestId: retained.receipt.meta.generation_id ?? retained.receipt.meta.request_id ?? frame.id ?? undefined }; await writeChunkJson(ctx.state.storage, bridgeKey, saved); }
          failure = 'image_generation_upstream_error'; break;
        }
        if (frame.type === 'image_generation.partial_image') {
          const slot = saved.slots.find(slot => slot.partial === frame.partial_image_index);
          if (!slot || typeof frame.b64_json !== 'string') fail('image_generation_protocol_error', 502);
          const blob = await storeImage(ctx, saved, bridgeKey, slot, fromBase64(frame.b64_json));
          if (!slot.published) { await onPartial?.({ type: 'response.image_generation_call.partial_image', item_id: itemId, partial_image_index: slot.partial, partial_image_b64: null, _image_blob: blob }); slot.published = true; await writeChunkJson(ctx.state.storage, bridgeKey, saved); }
        } else if (frame.type === 'image_generation.completed' || !frame.type && Array.isArray(frame.data) && frame.data.length === 1) {
          final = frame; break;
        }
      }
      if (!final && source.remote) final = { id: source.remote.provider_request_id, usage: source.remote.usage, data: [{ ...source.remote.source, revised_prompt: source.remote.revised_prompt }] };
      if (final) {
        const data = final.type === 'image_generation.completed' ? final : final.data[0];
        saved.legacy_usage = legacyImageUsage(source, final);
        saved.known = { ...source.known, output_format: data.output_format ?? final.output_format ?? source.known?.output_format, revised_prompt: data.revised_prompt ?? source.known?.revised_prompt, background: final.background ?? source.known?.background, quality: final.quality ?? source.known?.quality, size: source.known?.size };
        await writeChunkJson(ctx.state.storage, bridgeKey, saved);
        await resources();
        const bytes = await sourceBytes(ctx, saved, data), measured = raster(bytes);
        saved.known.output_format ??= measured.mime.split('/')[1];
        await storeImage(ctx, saved, bridgeKey, saved.slots[0]!, bytes); finalReady = true;
      } else if (saved.slots[0]!.blob) {
        const meter = await resources(), event = `legacy-image-candidate:${++saved.receipt_attempt}`;
        await writeChunkJson(ctx.state.storage, bridgeKey, saved);
        await requireResource(ctx.env, meter, event, 'r2_operation', 'class_b');
        const object = await ctx.env.WORKSPACES.get(saved.slots[0]!.blob!.object_key);
        await recordResource(ctx.env, meter, event, 'r2_operation', 'class_b', 1);
        if (object) { const bytes = new Uint8Array(await object.arrayBuffer()); await storeImage(ctx, saved, bridgeKey, saved.slots[0]!, bytes); finalReady = true; }
      }
    }
    saved.legacy_usage ??= legacyImageUsage(source, final);
    if (saved.legacy_usage && saved.hold) {
      await writeChunkJson(ctx.state.storage, bridgeKey, saved);
      await settleHostedService(ctx.env, saved.hold, saved.legacy_usage.cost, 'upstream', saved.legacy_usage.requestId, saved.legacy_usage.quantity);
      saved.settled = true;
    }
    if (finalReady) {
      for (const slot of saved.slots) if (slot.blob) await bindSlot(slot);
      saved.delivery ??= await reserveAccountResources(ctx.env, ctx.owner, `legacy-image-delivery:${await sha256hex(executionId)}`);
      const blob = saved.slots[0]!.blob!, fileId = await linkFile(ctx, itemId, blob);
      const item = { ...saved.known, id: itemId, type: 'image_generation_call', status: 'completed', result: null, _image_blob: blob, _image_delivery: saved.delivery };
      saved.result = { output: stringifyJson(source.result ?? { type: 'image_generation', item_id: itemId, status: 'completed', ...(fileId ? { file_id: fileId } : { file_link_pending: true }) }), items: [item] };
      saved.phase = 'complete';
    } else failure ??= source.failure ?? 'image_provider_outcome_unknown';
  } catch (error) {
    if (error instanceof HttpError && ['provider_receipt_missing', 'provider_receipt_integrity_mismatch', 'provider_receipt_decrypt_failed', 'provider_receipt_body_integrity_mismatch', 'image_generation_protocol_error'].includes(error.code)) failure = error.code;
    else throw error;
  }
  if (!saved.result) {
    const summary = source.result ?? { type: 'image_generation', item_id: itemId, status: 'failed', error: failure ?? 'image_provider_outcome_unknown', outcome_unknown: source.dispatched && !saved.legacy_usage, recoverable: !!source.provider_replies?.length };
    saved.result = { output: stringifyJson(summary), items: [{ ...saved.known, id: itemId, type: 'image_generation_call', status: 'failed', result: null }] };
  }
  await writeChunkJson(ctx.state.storage, bridgeKey, saved);
  for (const slot of saved.slots) await ctx.env.DB.prepare('DELETE FROM owner_blob_capacity_holds WHERE account_id=? AND operation_id=?').bind(ctx.owner, slot.capacity).run();
  if (!source.dispatched) await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='released',capacity_bytes=0,expires_at_ms=NULL,updated_at_ms=? WHERE account_id=? AND operation_id=? AND NOT EXISTS(SELECT 1 FROM provider_response_frames WHERE account_id=? AND operation_id=? AND deleted=0)").bind(Date.now(), ctx.owner, executionId, ctx.owner, executionId).run();
  else if (saved.phase !== 'complete' && saved.legacy_usage?.quantity !== 0) await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='recovery',expires_at_ms=NULL,updated_at_ms=? WHERE account_id=? AND operation_id=? AND state='reserved'").bind(Date.now(), ctx.owner, executionId).run();
  if (saved.phase === 'complete' || saved.legacy_usage?.quantity === 0) await ctx.env.DB.prepare("UPDATE provider_response_operations SET state='diagnostic',expires_at_ms=?,updated_at_ms=? WHERE account_id=? AND operation_id=? AND state IN ('reserved','recovery')").bind(Date.now() + 7 * 86400000, Date.now(), ctx.owner, executionId).run();
  if ((saved as Value).legacy_resources_owned && saved.resources) await finishRun(ctx.env, saved.resources);
  return saved.result;
}
