import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir,mkdtemp,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
const root=fileURLToPath(new URL('../../',import.meta.url));
test('native transcript formats stream the original source and preserve Markdown fences and numeric lexemes',async t=>{
  await mkdir(path.join(root,'.temp'),{recursive:true});const directory=await mkdtemp(path.join(root,'.temp/exports-journey-'));
  const entry=path.join(directory,'fixture.ts'),bundle=path.join(directory,'fixture.mjs');
  await writeFile(entry,`import {exportTranscript} from ${JSON.stringify(path.join(root,'apps/worker/src/exports.ts'))};import {readJson,errorResponse} from ${JSON.stringify(path.join(root,'apps/worker/src/util.ts'))};export default {async fetch(req){try{return await exportTranscript(new URL(req.url),await readJson(req));}catch(error){return errorResponse(error);}}};`);
  const built=spawnSync(process.execPath,[path.join(root,'node_modules/esbuild/bin/esbuild'),entry,'--bundle','--format=esm','--platform=browser',`--outfile=${bundle}`],{encoding:'utf8'});assert.equal(built.status,0,built.stderr);
  const mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:bundle}],compatibilityDate:'2026-10-23',outboundService(){throw Error('An export must not invoke a provider');}}));t.after(()=>mf.dispose());
  const transcript={session:{id:'session_fixture',pinned:{instructions:'Pinned fixed 雪'}},messages:[{role:'assistant',content:'Before compaction ``` and ````',reasoning_content:'original source'},{role:'tool',tool_call_id:'clock-call',content:'actual output'}],pending_messages:[{role:'user',content:'Pending intent'}],input_tokens:42,compact_count:3,exported_at_ms:123};
  const raw=JSON.stringify(transcript).replace('"original source"','"original source","large":9007199254740993,"fraction":1.0');
  async function request(query,status=200){const response=await mf.dispatchFetch(`https://fixture/export${query}`,{method:'POST',body:raw});assert.equal(response.status,status);return response;}
  const json=await request('');assert.equal(json.headers.get('x-export-message-count'),'2');assert.equal(json.headers.get('x-export-pending-count'),'1');assert.equal(json.headers.get('content-disposition'),'attachment; filename="conversation-session_fixture.json"');
  const jsonText=await json.text();assert.ok(jsonText.includes('"large":9007199254740993'));assert.ok(jsonText.includes('"fraction":1.0'));const parsed=JSON.parse(jsonText);assert.equal(parsed.schema_version,1);assert.deepEqual(parsed.context,{input_tokens:42,compact_count:3});assert.equal(parsed.messages[0].reasoning_content,'original source');
  const lines=(await (await request('?format=jsonl')).text()).trimEnd().split('\n').map(line=>JSON.parse(line));assert.equal(lines.length,4);assert.equal(lines[0].type,'session');assert.deepEqual(lines.slice(1).map(line=>[line.type,line.sequence]),[['message',0],['message',1],['pending_message',0]]);
  const markdown=await(await request('?format=markdown')).text();assert.ok(markdown.startsWith('# Conversation\n\n'));assert.ok(markdown.includes('`````json\n'));assert.ok(markdown.includes('"large": 9007199254740993'));assert.ok(markdown.includes('"fraction": 1.0'));assert.ok(markdown.includes('## Pending message 0'));
  for(const query of ['?format=csv','?format=json&format=jsonl','?unexpected=1'])assert.equal((await(await request(query,400)).json()).error.code,'invalid_export_format');
});
