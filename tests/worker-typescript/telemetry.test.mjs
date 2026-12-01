import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const root = fileURLToPath(new URL('../../', import.meta.url));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const parentSpan = '00f067aa0ba902b7';
test('native telemetry parses W3C context, scopes application spans and ends every operation', async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/native-telemetry-'));
  const entry = path.join(directory, 'index.js');
  await build({ stdin: { resolveDir: root, contents: `
    import {TraceContext,startSpan,traced,sanitizeFields,validatedBuildId,runProvenance} from './apps/worker/src/telemetry.ts';
    export default {async fetch(req,env,ctx){
      const trace=TraceContext.fromTraceparent(req.headers.get('traceparent'));
      const native=ctx.tracing.startSpan('test.telemetry.native'); native.setAttribute('app.trace_id',trace.trace_id); native.end();
      const records=[]; const source={tracing:{startSpan(name){const entry={name,attributes:{},ended:0};records.push(entry);return {setAttribute(k,v){entry.attributes[k]=v;return this},setStatus(v){entry.status=v;return this},end(){entry.ended++}}}}};
      const normal=startSpan('normal',trace,source);normal.end();normal.end();normal.fail('late');
      try{await traced('failure',trace,async()=>{const e=new Error('DO NOT LOG THIS PAYLOAD');e.code='provider_error';throw e},source)}catch{}
      const headers=new Headers();trace.child().inject(headers);
      const invalid=['00-'+ '0'.repeat(32)+'-00f067aa0ba902b7-01','00-4bf92f3577b34da6a3ce929d0e0e4736-'+ '0'.repeat(16)+'-01','ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01','00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01','00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra'];
      const future=TraceContext.fromTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-fe-future');
      const provenance=await runProvenance({id:'s',agent_id:'a',pinned:{agent_revision:1,instructions:'DO NOT EMIT',tools:[{name:'time',version:'v1'}]},configuration:{agent_revision:2,tools:[{name:'time',version:'v1'}],unavailable_tools:[]}},'run_test','a'.repeat(40),trace.trace_id);
      return Response.json({trace:trace.traceparent(),child:headers.get('traceparent'),records,invalid:invalid.map(value=>TraceContext.parse(value)===undefined),future:future.traceparent(),fresh:TraceContext.fromTraceparent().traceparent(),validBuild:validatedBuildId('a'.repeat(40)),invalidBuild:validatedBuildId('arbitrary environment text'),provenance,sanitized:sanitizeFields({run_id:'run_ok',status:200,duration_ms:-1,mcp_protocol_error_code:-32601,prompt:'DO NOT LOG THIS PAYLOAD',body:'secret',content_type:'text/event-stream; charset=utf-8',observation:{phase:'headers',upstream_status:502,body:'secret'}})});
    }};
  ` }, outfile: entry, bundle: true, platform: 'neutral', format: 'esm', external: ['cloudflare:workers'] });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: entry }], modulesRoot: directory, compatibilityDate: '2026-10-23' }));
  t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://trace.test/probe', { headers: { traceparent: `00-${traceId}-${parentSpan}-03` } });
  const result = await response.json(); assert.equal(response.status, 200);
  const trace = result.trace.split('-'), child = result.child.split('-');
  assert.equal(trace[1], traceId); assert.notEqual(trace[2], parentSpan); assert.equal(trace[3], '01');
  assert.equal(child[1], traceId); assert.notEqual(child[2], trace[2]); assert.equal(child[3], '01');
  assert.ok(result.invalid.every(Boolean)); assert.equal(result.future.split('-')[1], traceId); assert.equal(result.future.split('-')[3], '00'); assert.equal(result.fresh.split('-')[3], '00');
  assert.deepEqual(result.records.map(record => record.ended), [1, 1]); assert.equal(result.records[1].status.code, 'error'); assert.equal(result.records[1].attributes['error.code'], 'provider_error'); assert.ok(result.records.every(record => record.attributes['app.trace_id'] === traceId));
  assert.equal(result.validBuild, 'a'.repeat(40)); assert.equal(result.invalidBuild, 'unknown');
  assert.match(result.provenance.prefix_hash, /^[0-9a-f]{64}$/); assert.equal(result.provenance.config_revision, 2); assert.equal(result.provenance.registry_version, 'v1');
  assert.deepEqual(result.sanitized, { run_id: 'run_ok', status: 200, mcp_protocol_error_code: -32601, content_type: 'text/event-stream; charset=utf-8', observation: { phase: 'headers', upstream_status: 502 } });
  assert.ok(!JSON.stringify(result).includes('DO NOT LOG')); assert.ok(!JSON.stringify(result.provenance).includes('DO NOT EMIT'));
});
