import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { staticWorkerAssets } from './bundle.mjs';

const root = process.cwd();

test('actual Session retains a bounded replay window without losing committed live events or reusing array-index publication clocks', { timeout: 90000 }, async t => {
  await mkdir(path.join(root, '.temp'), { recursive: true });
  const directory = await mkdtemp(path.join(root, '.temp/response-retention-')), entry = path.join(directory, 'worker.mjs');
  const assets = staticWorkerAssets({ data: true });
  await build({ stdin: { resolveDir: root, contents: `
import {Session as ActualSession} from './apps/worker/src/session.ts';
import {appendResponseEvent,publicationDelta} from './apps/worker/src/response-events.ts';
import {writeChunkJson,readChunkJson} from './apps/worker/src/persistence.ts';
import {json,errorResponse} from './apps/worker/src/util.ts';
export class Session extends ActualSession {
 constructor(state,env){super(state,env);this.fixtureState=state;}
 async fetch(req){try{const url=new URL(req.url);if(!url.pathname.startsWith('/testing/'))return super.fetch(req);await this.loaded;const input=await req.json();
 if(url.pathname==='/testing/seed'){this.data={record:{id:'session',owner_id:'owner',agent_id:'agent',status:'idle',pinned:{model:{context_window:1000000},instructions:'',tools:[],skills:[],workspace:false},last_input_at_ms:Date.now()},messages:[],journal:[]};await writeChunkJson(this.fixtureState.storage,'session.v1',this.data);const events=Array.from({length:input.count??0},(_,index)=>({type:'response.output_text.delta',sequence_number:index+(input.first??0),delta:'x'}));const response={id:input.id,run_id:input.id,request:{model:'agent',include:[]},messages:[],output:[],status:input.status??'in_progress',events,published_events:input.published??events.length};await writeChunkJson(this.fixtureState.storage,'typescript.response:'+input.id,response);return json({ok:true});}
 if(url.pathname==='/testing/emit'){const response=await this.response(input.id);for(let index=0;index<(input.count??1);index++)this.event(response,{type:'response.output_text.delta',delta:'new-'+index});if(input.terminal){response.status='completed';this.event(response,{type:'response.completed',response:{id:response.id,status:'completed',output:[]}});}await this.saveResponse(response);if(input.terminal){for(const observer of this.observers.get(response.id)??[])await this.closeObserver(observer);this.observers.delete(response.id);}return json({count:response.events.length,first:response.events[0]?.sequence_number,last:response.events.at(-1)?.sequence_number,published_sequence:response.published_sequence,event_sequence:response.event_sequence,event_bytes:response.event_bytes});}
 if(url.pathname==='/testing/bytes'){const response={events:Array.from({length:4},(_,sequence_number)=>({type:'response.output_text.delta',sequence_number,delta:'x'.repeat(4*1024*1024-200)}))};appendResponseEvent(response,{type:'response.output_text.delta',delta:'y'.repeat(1000)});const before={count:response.events.length,last:response.events.at(-1).sequence_number,bytes:response.event_bytes,clock:response.event_sequence};let code;try{appendResponseEvent(response,{type:'response.output_text.delta',delta:'z'.repeat(16*1024*1024)});}catch(error){code=error.code;}return json({before,after:{count:response.events.length,last:response.events.at(-1).sequence_number,bytes:response.event_bytes,clock:response.event_sequence},first:response.events[0].sequence_number,code,stream_error:response.stream_error});}
 if(url.pathname==='/testing/search'){let reads=0;const events=Array.from({length:65536},(_,sequence)=>Object.defineProperty({},'sequence_number',{get(){reads++;return sequence;}}));const delta=publicationDelta(events,[],65534,65535);const evicted=publicationDelta([{sequence_number:20},{sequence_number:21}],[{sequence_number:18},{sequence_number:19},{sequence_number:20},{sequence_number:21}],17,21);return json({reads,delta:delta.map(event=>event.sequence_number),evicted:evicted.map(event=>event.sequence_number)});}
 if(url.pathname==='/testing/inspect'){const response=await this.response(input.id);return json({observers:this.observers.get(input.id)?.size??0,count:response.events.length,first:response.events[0]?.sequence_number,last:response.events.at(-1)?.sequence_number,published_sequence:response.published_sequence,published_events:response.published_events,event_sequence:response.event_sequence});}
 }catch(error){return errorResponse(error);}}
}
export default {fetch(req,env){return env.SESSIONS.get(env.SESSIONS.idFromName('owner:session')).fetch(req)}};` }, outfile: entry, bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:*'], plugins: [assets.plugin] });
  const options = { modulesRoot: directory, modules: [{ type: 'ESModule', path: entry }, ...await assets.modules(directory)], compatibilityDate: '2026-10-23', resourcePersistencePath: path.join(directory, 'state'), durableObjects: { SESSIONS: { className: 'Session', useSQLite: true } }, bindings: { DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url') } };
  let mf = new Miniflare(convertV4MiniflareOptions(options)); t.after(() => mf.dispose());
  async function invoke(action, body) { const response = await mf.dispatchFetch('https://fixture/testing/' + action, { method: 'POST', body: JSON.stringify(body) }); const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value; }
  await invoke('seed', { id: 'resp_retained', count: 65536 });
  const liveRequest = mf.dispatchFetch('https://fixture/responses/resp_retained?stream=true&starting_after=65535&include_obfuscation=false');
  let observers = 0; for(let attempt=0;attempt<30;attempt++){observers=(await invoke('inspect',{id:'resp_retained'})).observers;if(observers)break;await new Promise(resolve=>setTimeout(resolve,10));} assert.equal(observers,1);
  const first = await invoke('emit', { id: 'resp_retained' });
  const live = await liveRequest;
  assert.equal(live.status, 200); assert.equal(live.headers.get('Content-Type'), 'text/event-stream'); const reader = live.body.getReader(); let wire = '';
  const draining = (async () => { const decoder = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) break; wire += decoder.decode(value, { stream: true }); } })();
  assert.equal(first.count, 49153); assert.equal(first.first, 16384); assert.equal(first.last, 65536); assert.equal(first.published_sequence, 65536);
  const second = await invoke('emit', { id: 'resp_retained', terminal: true });
  assert.equal(second.last, 65538); assert.equal(second.published_sequence, 65538);
  await draining;
  assert.ok(wire.includes('data:'), JSON.stringify({wire}));
  const events = wire.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events.map(event => event.sequence_number), [65536, 65537, 65538], 'Prefix retention cannot shift the live publication watermark');
  assert.equal(events.at(-1).type, 'response.completed');
  for (const suffix of ['?stream=true', '?stream=true&starting_after=16382']) {
    const expired = await mf.dispatchFetch('https://fixture/responses/resp_retained' + suffix);
    assert.equal(expired.status, 410); assert.deepEqual((await expired.json()).error, { type: 'agents_error', code: 'event_cursor_expired', message: 'Event replay window expired; retrieve the complete response instead' });
  }
  const retained = await mf.dispatchFetch('https://fixture/responses/resp_retained?stream=true&starting_after=65535&include_obfuscation=false');
  assert.equal(retained.status, 200); assert.equal(await retained.text(), wire);
  await mf.dispose(); mf = new Miniflare(convertV4MiniflareOptions(options));
  const cold = await mf.dispatchFetch('https://fixture/responses/resp_retained?stream=true&starting_after=65535&include_obfuscation=false');
  assert.equal(cold.status, 200); assert.equal(await cold.text(), wire, 'The durable sequence watermark survives actual workerd replacement');
  const size = await invoke('bytes', {});
  assert.equal(size.first, 1); assert.equal(size.before.count, 4); assert.ok(size.before.bytes <= 16 * 1024 * 1024);
  assert.deepEqual(size.before, size.after, 'An individually oversized event cannot mutate the retained log, byte count, or clock');
  assert.equal(size.code, 'response_event_limit'); assert.equal(size.stream_error, 'response_event_limit');
  await invoke('seed', { id: 'resp_partial', count: 3, first: 10, published: 2, status: 'completed' });
  const partial = await mf.dispatchFetch('https://fixture/responses/resp_partial?stream=true&starting_after=10&include_obfuscation=false');
  const partialEvents = (await partial.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(partialEvents.map(event => event.sequence_number), [11], 'Older published_events snapshots are interpreted against their retained array');
  const search = await invoke('search', {}); assert.ok(search.reads <= 40, 'One-frame flush searches the 65,536-entry retained log logarithmically'); assert.deepEqual(search.delta,[65535]); assert.deepEqual(search.evicted,[18,19,20,21], 'A single commit publishes pending evicted frames before its retained suffix exactly once');
  await invoke('seed', { id: 'resp_observed_a', count: 1 }); await invoke('seed', { id: 'resp_observed_b', count: 1 });
  const subscriptions = [];
  for (let index = 0; index < 8; index++) { const response = await mf.dispatchFetch('https://fixture/responses/' + (index % 2 ? 'resp_observed_a' : 'resp_observed_b') + '?stream=true'); assert.equal(response.status, 200); subscriptions.push(response); }
  const overflow = await mf.dispatchFetch('https://fixture/responses/resp_observed_a?stream=true');
  assert.equal(overflow.status, 429); assert.equal((await overflow.json()).error.code, 'observer_limit');
  await invoke('emit', { id: 'resp_observed_a', terminal: true }); await invoke('emit', { id: 'resp_observed_b', terminal: true });
  await Promise.all(subscriptions.map(response => response.text()));
});
