import { parseJson, stringifyJson, cloneJson, numberSource } from '../json.js';
import { HttpError, encoder, sha256hex, unbase64url } from '../util.js';
import type { ToolContext } from '../tools.js';
import { requireResource, recordResource, registerStorageObject, usdToMicrousd, type HostedServiceHold, type ResourceReservation } from '../billing.js';
type Value = any;
const chunkBytes = 1024 * 1024;
function fail(code: string): never { throw new HttpError(409, code, code); }
export function legacyImageExecutionKey(run: string, round: number, call: string): string { return `${encoder.encode(run).length}:${run}:${round}:${encoder.encode(call).length}:${call}`; }
export function legacyReceiptDescriptor(value: Value): Value {
  return { version: value.version, owner_sha256: value.owner_sha256, operation_sha256: value.operation_sha256, sha256: value.sha256, bytes: value.bytes, chunks: value.chunks, meta: { status: value.meta.status, content_type: value.meta.content_type, request_id: value.meta.request_id, generation_id: value.meta.generation_id, duration_ms: value.meta.duration_ms, stage: value.meta.stage } };
}
export async function legacyReceiptBase(owner: string, execution: string, raw: Value): Promise<string> {
  if (!raw || raw.version !== 1 || raw.owner_sha256 !== await sha256hex(owner) || raw.operation_sha256 !== await sha256hex(execution) || !/^[0-9a-f]{64}$/.test(raw.sha256) || !Number.isInteger(raw.bytes) || raw.bytes < 0 || raw.bytes > 24 * 1024 * 1024 || raw.chunks !== Math.max(1, Math.ceil(raw.bytes / chunkBytes)) || !raw.meta || raw.meta.stage !== 'body_received' || !Number.isInteger(raw.meta.status) || raw.meta.status < 100 || raw.meta.status > 599) fail('provider_receipt_identity_mismatch');
  return `provider-response-receipts/v1/${raw.owner_sha256}/${raw.operation_sha256}/${raw.sha256}/${await sha256hex(stringifyJson(legacyReceiptDescriptor(raw)))}`;
}
export async function readLegacyImageReceipt(ctx: ToolContext, execution: string, receipt: Value, resources: ResourceReservation, attempt: number, sequence: number): Promise<Value> {
  const base = await legacyReceiptBase(ctx.owner, execution, receipt), bytes = new Uint8Array(receipt.bytes);
  const key = await crypto.subtle.importKey('raw', unbase64url(ctx.env.DATA_ENCRYPTION_KEY), 'AES-GCM', false, ['decrypt']);
  for (let index = 0; index < receipt.chunks; index++) {
    const objectKey = `${base}/${String(index).padStart(2, '0')}`, length = Math.min(chunkBytes, receipt.bytes - index * chunkBytes);
    const event = `image-provider:${await sha256hex(execution)}:${sequence}:${attempt}:receipt_read_${index}`;
    await requireResource(ctx.env, resources, event, 'r2_operation', 'class_b');
    const object = await ctx.env.WORKSPACES.get(objectKey);
    await recordResource(ctx.env, resources, event, 'r2_operation', 'class_b', 1);
    if (!object) fail('provider_receipt_missing');
    await registerStorageObject(ctx.env, ctx.owner, null, objectKey, object.size, object.uploaded.getTime());
    const ciphertext = unbase64url(await object.text());
    if (ciphertext.length !== length + 29 || ciphertext[0] !== 1) fail('provider_receipt_integrity_mismatch');
    let plaintext: Uint8Array;
    try { plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ciphertext.subarray(1, 13), additionalData: encoder.encode(`${base}:chunk:${index}:${length}`) }, key, ciphertext.subarray(13))); }
    catch { return fail('provider_receipt_decrypt_failed'); }
    if (plaintext.length !== length) fail('provider_receipt_integrity_mismatch');
    bytes.set(plaintext, index * chunkBytes);
  }
  if (await sha256hex(bytes) !== receipt.sha256) fail('provider_receipt_body_integrity_mismatch');
  try { return parseJson<Value>(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { return fail('image_generation_protocol_error'); }
}
function budgetIdentity(raw: Value): Value {
  const budget = raw.budget;
  if (!budget || !['seedream5', 'reported_cost'].includes(budget.service) || typeof budget.platform_funded !== 'boolean' || !Number.isSafeInteger(budget.ceiling_microusd) || budget.ceiling_microusd < 0 || typeof budget.price_revision !== 'string' || !budget.price_revision) fail('tool_service_hold_identity_conflict');
  if (budget.service === 'seedream5') return { service: 'seedream5', platform_funded: budget.platform_funded, ceiling_microusd: budget.ceiling_microusd, price_revision: budget.price_revision };
  if (budget.unit !== 'generated_image') fail('tool_service_hold_identity_conflict');
  return { service: 'reported_cost', platform_funded: budget.platform_funded, ceiling_microusd: budget.ceiling_microusd, unit: budget.unit, price_revision: budget.price_revision };
}
export async function restoreLegacyImageHold(ctx: Pick<ToolContext, 'env' | 'owner' | 'sessionId'>, execution: string, raw: Value): Promise<HostedServiceHold | undefined> {
  if (!raw) return undefined;
  const budget = budgetIdentity(raw), ceiling = budget.platform_funded ? String(budget.ceiling_microusd) : '0';
  const expectedId = `tool_${await sha256hex(stringifyJson([ctx.owner, execution, budget.service]))}`;
  const digest = await sha256hex(stringifyJson([ctx.owner, ctx.sessionId, execution, raw.request_digest, raw.admitted_at_ms, budget]));
  if (raw.id !== expectedId || raw.owner !== ctx.owner || raw.session !== ctx.sessionId || raw.operation !== execution || !/^[0-9a-f]{64}$/.test(raw.request_digest) || !Number.isSafeInteger(raw.admitted_at_ms) || raw.admitted_at_ms < 0) fail('tool_service_hold_identity_conflict');
  const row = await ctx.env.DB.prepare('SELECT request_hash,idempotency_key,CAST(reserved_microusd AS TEXT) AS amount,state FROM usage_reservations WHERE id=? AND account_id=? AND session_id=?').bind(expectedId, ctx.owner, ctx.sessionId).first<Value>();
  if (!row || row.request_hash !== digest || row.idempotency_key !== `tool:${budget.service}:${execution}` || row.amount !== ceiling || !['reserved', 'settled'].includes(row.state)) fail('tool_service_hold_identity_conflict');
  return { id: raw.id, owner: raw.owner, sessionId: raw.session, operationId: execution, ceilingMicrousd: ceiling, platformFunded: budget.platform_funded, revision: budget.price_revision, unit: 'generated_image', service: budget.service, requestDigest: raw.request_digest };
}
export function legacyImageUsage(manifest: Value, observed?: Value): { cost: string; quantity: number; requestId?: string } | undefined {
  const usage = manifest.usage;
  if (usage?.service === 'confirmed_no_charge') return { cost: '0', quantity: 0, requestId: usage.provider_request_id ?? undefined };
  const known = usage?.service === 'generated_image' || usage?.service === 'reported_cost';
  const rawCost = usage?.reported_cost_usd ?? observed?.usage?.cost;
  const requestId = usage?.provider_request_id ?? observed?.id ?? observed?.provider_request_id ?? undefined;
  if (!known && !observed) return undefined;
  if (!manifest.profile.platform_funded) return { cost: '0', quantity: usage?.units ?? 1, requestId };
  if (rawCost == null) return manifest.profile.model === 'bytedance-seed/seedream-5-0-flash' ? { cost: '18000', quantity: 1, requestId } : undefined;
  const lexical = usage?.reported_cost_usd != null ? numberSource(usage, 'reported_cost_usd') : numberSource(observed.usage, 'cost');
  return { cost: usdToMicrousd(lexical ?? String(rawCost)), quantity: 1, requestId };
}
