import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../../', import.meta.url));
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
function legacySeal(key, reference, owner = 'alice') {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`responses:native-item:v1:${owner}:${reference.public_id}`));
  return 'mnri1.' + Buffer.concat([Buffer.from([1]), nonce, cipher.update(JSON.stringify(reference)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

test('native item handles retain legacy encrypted references and private chunk authority', { timeout: 30000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/native-handles-')), entry = path.join(directory, 'worker.js');
  await build({ stdin: { resolveDir: root, contents: `
import * as handles from './apps/worker/src/native-item-handles.ts';
import {readChunkJson,writeChunkJson} from './apps/worker/src/persistence.ts';
import {errorResponse,json} from './apps/worker/src/util.ts';
export class Fixture {
 constructor(state,env){this.state=state;this.env=env;}
 async fetch(req){try{const input=await req.json(),storage=this.state.storage;
 const record=await storage.get('fixture:record');
 if(input.op==='seed'){await storage.put(input.entries);return json({ok:true});}
 if(input.op==='context')return json(await handles.createNativeItemContext(input.owner,input.agent,input.pinned,input.config));
 if(input.op==='open')return json(await handles.openNativeItem(this.env.DATA_ENCRYPTION_KEY,input.context,input.id,input.token));
 if(input.op==='token')return json({token:await handles.nativeItemToken(storage,this.env.DATA_ENCRYPTION_KEY,input.owner,input.id)});
 if(input.op==='read')return json(await handles.readNativeItem(storage,record,input.reference));
 if(input.op==='lookup')return json(await handles.lookupNativeItem(storage,record,input.id,input.reference,input.binding,id=>storage.get('fixture:response:'+id)));
 if(input.op==='persist')return json(await handles.persistNativeOutput(storage,record,input.context,input.response,input.round,input.items,input.ids));
 if(input.op==='tamper'){await writeChunkJson(storage,input.key,input.item);return json({ok:true});}
 if(input.op==='resolve')return json(await handles.resolveNativeInput(this.env,input.context,input.items,{record,storage,readResponse:id=>storage.get('fixture:response:'+id)}));
 if(input.op==='origin')return json(await handles.resolveNativeOrigin(this.env,input.context,input.id,input.origin,{record,storage,readResponse:id=>storage.get('fixture:response:'+id)}));
 if(input.op==='conversation')return json(await handles.resolveNativeConversation(this.env,input.context,input.items,input.provenance,{record,storage,readResponse:id=>storage.get('fixture:response:'+id)}));
 if(input.op==='lookup-request')return json(await handles.lookupNativeItemRequest(storage,record,input.input,id=>storage.get('fixture:response:'+id)));
 if(input.op==='resolve-origins')return json(await handles.resolveNativeInputWithOrigins(this.env,input.context,input.items,{record,storage,readResponse:id=>storage.get('fixture:response:'+id)}));
 if(input.op==='authorized')return json([...await handles.authorizedNativeOrigins(storage,input.history,input.candidates)]);
 if(input.op==='origin-digest')return json(await handles.nativeOriginDigest(input.item));
 if(input.op==='route')return json(handles.nativeResponseId(input.id));
 if(input.op==='effective')return json(handles.effectiveNativeOutputIndices(input.items,input.dynamic,input.status));
 throw new Error('unknown fixture operation');
 }catch(error){return errorResponse(error);}}
}
export default{async fetch(req,env){const input=await req.clone().json();return env.ITEMS.get(env.ITEMS.idFromName(input.actor??'source')).fetch(req)}};` }, outfile: entry, bundle: true, platform: 'browser', format: 'esm' });
  const key = randomBytes(32);
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: entry }], modulesRoot: directory, compatibilityDate: '2026-10-23', durableObjects: { ITEMS: { className: 'Fixture', useSQLite: true } }, resourcePersistencePath: path.join(directory, 'state'), bindings: { DATA_ENCRYPTION_KEY: key.toString('base64url') } }));
  t.after(() => mf.dispose());
  async function invoke(input, status = 200) {
    const response = await mf.dispatchFetch('https://handles.test/', { method: 'POST', body: JSON.stringify(input) });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }
  const pinned = { model: { provider: 'byok', credential_id: 'cred_source', model: 'native-model', protocol: 'responses', context_window: 8192, max_output_tokens: 64 }, agent_revision: 1, instructions: 'Pinned policy 雪', tools: [], skills: [], compaction_percent: 80, workspace: false, prompt_layout: 'append_only_v1' };
  const config = { protocol: 'responses', base_url: 'https://native.test/v1' };
  const context = await invoke({ op: 'context', owner: 'alice', agent: 'agent', pinned, config });
  assert.equal(context.pin_hash, digest(pinned));
  assert.equal(context.provider_binding, digest({ owner: 'alice', provider: 'byok', protocol: 'responses', base_url: config.base_url, model: 'native-model', credential_id: 'cred_source' }));
  const record = { id: 'session', owner_id: 'alice', agent_id: 'agent', pinned };
  const raw = { type: 'reasoning', id: 'vendor-private-reasoning', encrypted_content: 'PRIVATE_VENDOR_CIPHERTEXT', content: [{ type: 'reasoning_text', text: 'PRIVATE_PROVIDER_REASONING' }], summary: [{ type: 'summary_text', text: 'Public summary' }] };
  const reference = { version: 1, source_session_id: 'session', response_id: 'resp_one', public_id: 'item_resp_one_0_2', generation: 'a'.repeat(64), index: 2, agent: 'agent', pin_hash: context.pin_hash, provider_binding: context.provider_binding, digest: digest(raw) };
  const slot = `native:${reference.generation}:entry:2`, bytes = Buffer.from(canonical(raw));
  await invoke({ op: 'seed', entries: { 'fixture:record': record, [`native:public:${reference.public_id}`]: reference, [slot]: { generation: 'legacychunks', chunks: 1, bytes: bytes.length }, [`${slot}:legacychunks:0`]: [...bytes], 'fixture:response:resp_one': { request: { store: true }, input_items: [], output: [] } } });
  const token = legacySeal(key, reference);
  assert.deepEqual(await invoke({ op: 'open', context, id: reference.public_id, token }), reference);
  assert.deepEqual(await invoke({ op: 'read', reference }), raw);
  assert.deepEqual(await invoke({ op: 'lookup', id: reference.public_id, binding: context.provider_binding }), raw);
  const retainedToken = (await invoke({ op: 'token', owner: 'alice', id: reference.public_id })).token;
  assert.equal((await invoke({ op: 'token', owner: 'alice', id: reference.public_id })).token, retainedToken);
  assert.ok(retainedToken.startsWith('mnri1.'));
  assert.ok(!retainedToken.includes('PRIVATE_'));
  const envelope = Buffer.from(retainedToken.slice(6), 'base64url');
  assert.equal(envelope[0], 1);
  const decrypt = createDecipheriv('aes-256-gcm', key, envelope.subarray(1, 13));
  decrypt.setAAD(Buffer.from(`responses:native-item:v1:alice:${reference.public_id}`));
  decrypt.setAuthTag(envelope.subarray(-16));
  assert.deepEqual(JSON.parse(Buffer.concat([decrypt.update(envelope.subarray(13, -16)), decrypt.final()]).toString()), reference);
  for (const [field, value] of [['owner', 'bob'], ['agent', 'other'], ['pin_hash', 'c'.repeat(64)], ['provider_binding', 'd'.repeat(64)]]) {
    const rejected = await invoke({ op: 'open', context: { ...context, [field]: value }, id: reference.public_id, token }, 400);
    assert.ok(['invalid_native_item_handle', 'native_item_context_mismatch'].includes(rejected.error.code));
  }
  for (const invalidToken of [token+'=', 'mnri1.invalid', legacySeal(key, { ...reference, unexpected: true }), 'mnri1.'+'x'.repeat(8193)]) await invoke({ op: 'open', context, id: reference.public_id, token: invalidToken }, 400);
  assert.deepEqual(await invoke({ op: 'resolve', context, items: [{ type: 'reasoning', id: reference.public_id, encrypted_content: token, summary: [{ type: 'summary_text', text: 'CALLER_REWRITTEN' }] }] }), [raw]);
  await invoke({ op: 'seed', entries: { 'fixture:response:resp_one': { request: { store: false }, output: [] } } });
  assert.equal((await invoke({ op: 'lookup', id: reference.public_id, binding: context.provider_binding }, 404)).error.code, 'response_not_retained');
  assert.deepEqual(await invoke({ op: 'lookup', id: reference.public_id, reference, binding: context.provider_binding }), raw, 'sealed private handles do not require a retained public response');
  const ordinary = { id: 'msg_resp_old_0', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Old retained public item' }] };
  await invoke({ op: 'seed', entries: { 'fixture:response:resp_old': { request: { store: true }, output: [ordinary] } } });
  const { id, ...withoutId } = ordinary;
  assert.deepEqual(await invoke({ op: 'lookup', id: ordinary.id, binding: context.provider_binding }), withoutId);
  const refs = await invoke({ op: 'persist', context, response: 'resp_new', round: 0, items: [raw], ids: ['item_resp_new_0_0'] });
  assert.deepEqual(await invoke({ op: 'read', reference: refs[0] }), raw);
  assert.deepEqual(await invoke({ op: 'persist', context, response: 'resp_new', round: 0, items: [raw], ids: ['item_resp_new_0_0'] }), refs);
  assert.equal((await invoke({ op: 'persist', context, response: 'resp_new', round: 0, items: [{ ...raw, id: 'different' }], ids: ['item_resp_new_0_0'] }, 409)).error.code, 'native_context_operation_conflict');
  const extended = await invoke({ op: 'persist', context, response: 'resp_new', round: 0, items: [raw, ordinary], ids: ['item_resp_new_0_0', 'item_resp_new_0_1'] });
  assert.deepEqual(extended[0], refs[0], 'native streaming prefix extension preserves the first published reference');
  assert.deepEqual(await invoke({ op: 'read', reference: extended[1] }), ordinary);
  const nativeHistory = { source_session_id: 'session', generation: refs[0].generation, end: 2, provider_binding: context.provider_binding };
  assert.deepEqual(await invoke({ op: 'authorized', history: nativeHistory, candidates: [digest(raw), digest(ordinary), 'f'.repeat(64)] }), [digest(raw), digest(ordinary)]);
  assert.deepEqual(await invoke({ op: 'authorized', history: { ...nativeHistory, window: { begin: 1 } }, candidates: [digest(raw), digest(ordinary)] }), [digest(ordinary)]);
  assert.deepEqual(await invoke({ op: 'authorized', history: { ...nativeHistory, window: { begin: 1, protected: [0] } }, candidates: [digest(raw), digest(ordinary)] }), [digest(raw), digest(ordinary)]);
  const output = { type: 'function_call_output', call_id: 'call', output: 'result' };
  assert.equal(await invoke({ op: 'origin-digest', item: { ...output, output: [{ type: 'input_text', text: 'result' }] } }), digest(output));
  const origin = { source_session_id: 'session', response_id: 'resp_one', provider_binding: context.provider_binding };
  assert.deepEqual(await invoke({ op: 'origin', context, id: reference.public_id, origin }), raw);
  await invoke({ op: 'origin', context, id: reference.public_id, origin: { ...origin, response_id: 'resp_other' } }, 400);
  assert.deepEqual(await invoke({ op: 'lookup-request', input: { id: reference.public_id, binding: context.provider_binding, reference: null, trusted_origin: true, expected_response: 'resp_one' } }), raw);
  await invoke({ op: 'lookup-request', input: { id: reference.public_id, binding: context.provider_binding, trusted_origin: true, expected_response: 'resp_other' } }, 404);
  const publicReasoning = { id: reference.public_id, type: 'reasoning', summary: raw.summary };
  assert.deepEqual(await invoke({ op: 'conversation', context, items: [publicReasoning], provenance: { [reference.public_id]: origin } }), [raw]);
  const transferred = await invoke({ op: 'conversation', context: { ...context, provider_binding: 'e'.repeat(64) }, items: [publicReasoning], provenance: { [reference.public_id]: origin } });
  assert.deepEqual(transferred, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Public summary', annotations: [] }] }]);
  const resolvedOrigins = await invoke({ op: 'resolve-origins', context, items: [{ type: 'reasoning', id: reference.public_id, encrypted_content: token }] });
  assert.deepEqual(resolvedOrigins, { items: [raw], provenance: { [reference.public_id]: origin } });
  await invoke({ op: 'tamper', key: slot, item: { ...raw, encrypted_content: 'replaced' } });
  assert.equal((await invoke({ op: 'read', reference }, 500)).error.code, 'native_item_integrity_error');
  for (const id of ['item_resp_under_score_12_34', 'resp_under_score_input_2', 'msg_resp_under_score_3', 'fc_resp_under_score_4']) assert.equal(await invoke({ op: 'route', id }), 'resp_under_score');
  for (const id of ['vendor', 'item_foreign_0_1', 'item_resp_one_bad_1', 'item_resp_one_0_1/../other']) await invoke({ op: 'route', id }, 400);
  const partial = { type: 'function_call', name: '__agents_call_tool', status: 'incomplete', arguments: '{"name":' };
  assert.deepEqual(await invoke({ op: 'effective', items: [partial, raw, partial, ordinary], dynamic: true, status: 'incomplete' }), [1, 3]);
});

process.env.TYPESCRIPT_WORKER_BUNDLE ??= '.temp/worker-typescript/bundle/index.js';
await import('../worker/native-item-handles.test.mjs');
