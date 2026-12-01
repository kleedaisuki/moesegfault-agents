import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd();
const rust = path.resolve(process.env.RUST_WORKER_BUILD_DIR ?? 'legacy/crates/agents-worker/build');
const hasRust = ['worker/shim.mjs', 'index.js', 'index_bg.wasm'].every(name => existsSync(path.join(rust, name)));

test('public Responses retain exact Rust nulls, echoed controls, public tool descriptors and usage detail boundaries', { timeout: 60000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/response-view-'));
  const seed = path.join(directory, 'seed.mjs'), native = path.join(directory, 'native.mjs');
  await build({ stdin: { resolveDir: root, contents: `import {writeChunkJson} from './apps/worker/src/persistence.ts'; export class Session {constructor(state){this.state=state} async fetch(req){const data=await req.json(); await writeChunkJson(this.state.storage,'session.v1',data.state); for(const entry of data.responses){await writeChunkJson(this.state.storage,'response:'+entry.old.id,entry.old);await writeChunkJson(this.state.storage,'typescript.response:'+entry.current.id,entry.current);}return Response.json({ok:true});}} export default {fetch(){return new Response('fixture')}};` }, outfile: seed, bundle: true, format: 'esm', platform: 'browser' });
  const assets = staticWorkerAssets({ data: true });
  await build({ entryPoints: ['apps/worker/src/index.ts'], outfile: native, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  const modules = [{ type: 'ESModule', path: native }, ...await assets.modules(directory)];
  for (const asset of modules.slice(1)) await writeFile(asset.path, asset.contents);
  await mkdir(path.join(root, '.temp/worker-typescript'), { recursive: true });
  await writeFile(path.join(root, '.temp/worker-typescript/response-view-bundle-path.txt'), native + '\n');
  const common = { name: 'response-public-contract', compatibilityDate: '2026-10-23', resourcePersistencePath: path.join(directory, 'state'),
    durableObjects: { SESSIONS: { className: 'Session', useSQLite: true } }, d1Databases: ['DB'], r2Buckets: ['WORKSPACES', 'CONVERSATIONS', 'DIAGNOSTICS'],
    ratelimits: Object.fromEntries(['INGRESS','ACCOUNT','MUTATION'].map((name,index)=>[`${name}_RATE_LIMITER`,{namespace_id:`${index+1}`,simple:{limit:name === 'INGRESS' ? 1 : 1000,period:60}}])),
    bindings: { ENVIRONMENT: 'test', APP_ORIGIN: 'https://agents.test', ALLOWED_ORIGIN: 'https://agents.test', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url') }, outboundService() { throw Error('Public retrieval must never dispatch inference'); } };
  const mf = new Miniflare(convertV4MiniflareOptions({ ...common, modulesRoot: directory, modules: [{ type: 'ESModule', path: seed }] }));
  t.after(() => mf.dispose());
  const at = Date.now();
  const record = { id: 'session_public_wire', owner_id: 'owner', agent_id: 'agent', status: 'idle', runtime_profile: 'basic1g',
    created_at_ms: at, last_input_at_ms: at, input_revision: 1, workspace_snapshot: null,
    pinned: { agent_revision: 1, model: { provider: 'openrouter', model: 'test', context_window: 10000, max_output_tokens: 100 }, instructions: '', tools: [], skills: [], workspace: false, compaction_percent: 80 } };
  const known = { input_tokens: 12, output_tokens: 4, cached_tokens: 3, reasoning_tokens: 1, cache_write_tokens: 2 };
  const examples = [
    { name: 'default', request: { model: 'agent', input: 'Hi' }, usage: known },
    { name: 'unknown', request: { model: 'agent', input: 'Hi' }, usage: { ...known, reasoning_tokens: null, cache_write_tokens: null } },
    { name: 'unreported', request: { model: 'agent', input: 'Hi' }, usage: { ...known, reported: false } },
    { name: 'echo', request: { model: 'agent', input: 'Hi', instructions: 'Response policy', max_output_tokens: 70, max_tool_calls: 6,
      temperature: 0.35, top_p: 0.8, top_logprobs: 4, reasoning: { effort: 'low', summary: 'auto' },
      parallel_tool_calls: false, tool_choice: 'none', metadata: { exact: '雪' }, background: true, store: true,
      conversation: 'conv_public', context_management: [{ type: 'compaction', compact_threshold: 123 }],
      prompt_cache_key: 'cache', prompt_cache_options: { mode: 'explicit', ttl: '30m' }, prompt_cache_retention: 'in_memory',
      safety_identifier: 'owner', user: 'user', moderation: { model: 'fixture-moderation', policy: { input: { mode: 'score' }, output: { mode: 'block' } } }, service_tier: 'auto' }, usage: known,
      effective_service_tier: 'priority' },
    { name: 'tools', request: { model: 'agent', input: 'Hi', tools: [
      { type: 'function', name: 'simple', description: null, strict: null },
      { type: 'namespace', name: 'group', tools: [] },
      { type: 'mcp', server_label: 'private', server_url: 'https://fixture.test/mcp', authorization: 'secret', headers: { Authorization: 'secret' } },
      { type: 'code_interpreter', container: { type: 'auto', network_policy: { mode: 'allowlist', allowed_domains: ['fixture.test'], domain_secrets: [{ domain: 'fixture.test', name: 'TOKEN', value: 'secret' }] } } },
      { type: 'shell', environment: { type: 'local', network_policy: { mode: 'allowlist', domain_secrets: [{ value: 'secret' }] } } },
    ] }, usage: known },
    { name: 'cancelled', request: { model: 'agent', input: 'Hi' }, usage: known, cancel_requested: true },
    { name: 'failed', request: { model: 'agent', input: 'Hi' }, usage: known, error: 'provider_outcome_unknown', status: 'failed' },
    { name: 'incomplete', request: { model: 'agent', input: 'Hi' }, usage: known, incomplete_reason: 'max_output_tokens', status: 'incomplete' },
  ];
  const responses = examples.map((example, index) => {
    const id = `resp_public_${index}`, status = example.status ?? 'completed';
    const output = [{ id: `msg_${id}_0`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Answer 雪', annotations: [], logprobs: [] }] }];
    const oldUsage = { prompt_tokens: example.usage.input_tokens, completion_tokens: example.usage.output_tokens,
      cached_tokens: example.usage.cached_tokens, total_tokens: 16, reasoning_tokens: example.usage.reasoning_tokens,
      cache_write_tokens: example.usage.cache_write_tokens, reported: example.usage.reported ?? true };
    const shared = { id, request: example.request, created_at: Math.floor(at / 1000), completed_at: Math.floor(at / 1000),
      output, status, error: example.error ?? null, incomplete_reason: example.incomplete_reason ?? null,
      cancel_requested: example.cancel_requested ?? false, effective_service_tier: example.effective_service_tier,
      input_items: [], events: [], next_sequence: 0, reserved_sequence_end: 65552, awaiting_calls: [], stream_item: null };
    return { old: { ...shared, usage: oldUsage }, current: { ...shared, usage: example.usage, messages: [], request_hash: '', run_id: id } };
  });
  const queryData = [0, 1, 2].map(index => ({ type: 'message', id: `item_${index}`, role: 'user', content: [{ type: 'input_image', image_url: `https://fixture/${index}`, detail: 'low' }] }));
  const retrievalId = 'resp_retrieval', apiKey = 'mag_public_retrieval_fixture';
  const retrieval = {...responses[0].old, id: retrievalId, input_items: queryData,
    output: [{ id: 'item_resp_retrieval_0_0', type: 'reasoning', summary: [], encrypted_content: 'fixture-private-handle' }],
    events: [0,1,2,3].map(sequence_number => ({type:'response.output_text.delta',sequence_number,delta:`frame-${sequence_number}`}))};
  const queryRows = [retrieval, {...retrieval,id:'resp_unretained',request:{...retrieval.request,store:false}}]
    .map(old=>({old,current:{...old,usage:known,messages:[],request_hash:'',run_id:old.id}}));
  const namespace = await mf.getDurableObjectNamespace('SESSIONS'), key = namespace.idFromName('owner:session_public_wire');
  await namespace.get(key).fetch('https://session/seed', { method: 'POST', body: JSON.stringify({ state: { record, messages: [], journal_count: 0 }, responses: [...responses,...queryRows] }) });
  const db = await mf.getD1Database('DB');
  await db.batch([
    db.prepare('CREATE TABLE api_keys (account_id TEXT, key_hash TEXT, revoked_at INTEGER, last_used_at INTEGER)'),
    db.prepare('CREATE TABLE sessions (account_id TEXT, id TEXT, config_snapshot_json TEXT)'),
    db.prepare('CREATE TABLE response_routes (id TEXT, session_id TEXT, agent_id TEXT, request_hash TEXT, idempotency_hash TEXT, account_id TEXT)'),
    db.prepare('INSERT INTO api_keys VALUES(?,?,NULL,?)').bind('owner',createHash('sha256').update(apiKey).digest('base64url'),Math.floor(at/1000)),
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').bind('owner',record.id,JSON.stringify({...record,do_id:key.toString()})),
    ...queryRows.map(({old})=>db.prepare('INSERT INTO response_routes VALUES(?,?,?, ?,NULL,?)').bind(old.id,record.id,'agent','query-fixture','owner')),
  ]);
  const versions = [['typescript', { modulesRoot: directory, modules }]];
  if (hasRust) versions.unshift(['rust', { modulesRoot: rust, modules: [{ type: 'ESModule', path: path.join(rust, 'worker/shim.mjs') }, { type: 'ESModule', path: path.join(rust, 'index.js') }, { type: 'CompiledWasm', path: path.join(rust, 'index_bg.wasm') }] }]);
  const observed = new Map(), queryResults = new Map();
  for (const [version, options] of versions) {
    await mf.setOptions(convertV4MiniflareOptions({ ...common, ...options }));
    const emptyOrigin = await mf.dispatchFetch('https://agents.test/healthz', {method:'OPTIONS',headers:{Origin:''}});
    assert.equal(emptyOrigin.status,204,`${version} treats an empty Origin as absent`);
    assert.equal(emptyOrigin.headers.get('Access-Control-Allow-Origin'),null);
    const allowedOrigin = await mf.dispatchFetch('https://agents.test/healthz', {method:'OPTIONS',headers:{Origin:'https://agents.test'}});
    assert.equal(allowedOrigin.status,204);
    assert.equal(allowedOrigin.headers.get('Access-Control-Max-Age'),'600');
    const limitedRequest = {headers:{'CF-Connecting-IP':version === 'rust' ? '192.0.2.1' : '192.0.2.2'}};
    assert.equal((await mf.dispatchFetch('https://agents.test/v1/models',limitedRequest)).status,401);
    const rateLimit = await mf.dispatchFetch('https://agents.test/v1/models',limitedRequest);
    assert.equal(rateLimit.status,429,`${version} limits repeated unauthenticated ingress`);
    assert.equal(rateLimit.headers.get('Retry-After'),'60');
    assert.equal((await rateLimit.json()).error.code,'request_rate_exceeded');
    const values = [];
    for (const response of responses) {
      const ns = await mf.getDurableObjectNamespace('SESSIONS');
      const reply = await ns.get(ns.idFromName('owner:session_public_wire')).fetch(`https://session/responses/${response.old.id}`);
      assert.equal(reply.status, 200); values.push(await reply.json());
    }
    observed.set(version, values);
    const queries = [
      [retrievalId, '/events?after=1&include_obfuscation=false', 200],
      [retrievalId, '?stream=true&starting_after=1&include_obfuscation=false', 200],
      [retrievalId, '/events?after=18446744073709551615', 200],
      [retrievalId, '/events?after=1&after=2', 400],
      [retrievalId, '?stream=true&starting_after=18446744073709551616', 400],
      [retrievalId, '?starting_after=0', 400],
      [retrievalId, '?include=reasoning.encrypted_content', 200],
      [retrievalId, '?include[]=unknown', 400],
      [retrievalId, '/input_items?before=item_2&order=asc&limit=1', 200],
      [retrievalId, '/input_items?after=item_1&order=desc', 200],
      [retrievalId, '/input_items?before=foreign', 400],
      [retrievalId, '/input_items?before=item_2&after=item_0', 400],
      ['resp_unretained','/events?after=1',404],
    ];
    const results=[];
    for (const [index, [response, suffix, status]] of queries.entries()) {
      const read=await mf.dispatchFetch(`https://agents.test/v1/responses/${response}${suffix}`, {headers:{Authorization:`Bearer ${apiKey}`,'CF-Connecting-IP':`192.0.2.${index+(version === 'rust' ? 10 : 30)}`}});
      const body=await read.text();assert.equal(read.status,status,`${version} ${suffix}: ${body}`);
      results.push(read.headers.get('Content-Type')?.includes('text/event-stream')?body.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))):JSON.parse(body));
    }
    queryResults.set(version,results);
  }
  const values = observed.get('typescript');
  if (hasRust) for (const [index, example] of examples.entries()) assert.deepEqual(values[index], observed.get('rust')[index], example.name);
  const retrieved=queryResults.get('typescript');
  if(hasRust)assert.deepEqual(retrieved,queryResults.get('rust'),'Public retrieval, replay cursors, and input pagination retain the archived wire contract');
  assert.deepEqual(retrieved[0],retrieved[1]);assert.deepEqual(retrieved[0].map(event=>event.sequence_number),[2,3]);
  assert.deepEqual(retrieved[2],[]);assert.equal(retrieved[6].output[0].encrypted_content,'fixture-private-handle');
  assert.deepEqual(retrieved[8],{object:'list',data:[queryData[0]],has_more:true,first_id:'item_0',last_id:'item_0'});
  assert.equal(values[0].temperature, null); assert.equal(values[0].top_p, null); assert.equal(values[0].reasoning, null);
  assert.ok(!Object.hasOwn(values[0], 'agents_usage')); assert.equal(values[1].usage, null); assert.ok(values[1].agents_usage);
  assert.equal(values[2].usage, null); assert.ok(!Object.hasOwn(values[2], 'agents_usage'));
  assert.equal(values[3].service_tier, 'priority'); assert.ok(!JSON.stringify(values[4]).includes('secret'));
  const python = process.env.MAGENTS_CURRENT_SCHEMA_PYTHON;
  if (python) {
    const checked = spawnSync(python, ['-c', 'import json,sys\nfrom openai.types.responses import Response\nfor value in json.load(sys.stdin): Response.model_validate(value,strict=True)\nprint("strict current SDK response schema passed")'],
      // The echoed moderation request and vendor tool-network policy are older
      // contracts than the current SDK result models; the Rust oracle covers them.
      { cwd: root, input: JSON.stringify(values.filter((_value, index) => index !== 3 && index !== 4)), encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  }
});

test('native completion retains only the upstream effective service tier', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(root, '.temp/response-tier-')), entry = path.join(directory, 'worker.mjs');
  const assets = staticWorkerAssets({ data: true });
  await build({ stdin: { resolveDir: root, contents: `import {sendPrepared} from './apps/worker/src/provider.ts'; export default {async fetch(req){const completion=await sendPrepared({target:{base_url:'https://provider.test/'+new URL(req.url).pathname.slice(1),protocol:'responses'},path:'/responses',headers:{},body:{}},new AbortController().signal);return Response.json(completion);}};` }, outfile: entry, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  const mf = new Miniflare(convertV4MiniflareOptions({ modulesRoot: directory, modules: [{ type: 'ESModule', path: entry }, ...await assets.modules(directory)], compatibilityDate: '2026-10-23',
    outboundService(req) { const tier = new URL(req.url).pathname.split('/')[1]; return Response.json({ id: 'vendor', status: 'completed', output: [], service_tier: tier, usage: { input_tokens: 1, output_tokens: 0 } }); } }));
  t.after(() => mf.dispose());
  for (const tier of ['auto', 'default', 'flex', 'scale', 'priority', 'fast', 'ultrafast']) {
    const result = await (await mf.dispatchFetch('https://fixture/' + tier)).json();
    assert.equal(result.effective_service_tier, tier);
  }
  const result = await (await mf.dispatchFetch('https://fixture/fabricated')).json();
  assert.ok(!Object.hasOwn(result, 'effective_service_tier'));
});
