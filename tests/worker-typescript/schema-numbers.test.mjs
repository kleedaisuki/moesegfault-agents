import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root=fileURLToPath(new URL('../../',import.meta.url));
test('bounded exact JSON Schema numbers preserve Rust arbitrary-precision decisions in workerd',async t=>{
  const directory=await mkdtemp(path.join(root,'.temp/schema-numbers-')),entry=path.join(directory,'worker.js');
  await build({stdin:{resolveDir:root,contents:`
import {parseJson} from './apps/worker/src/json.ts';
import {validateToolSchema,validateToolInstance,validateStructuredOutput,projectClientOutput,validateClientRequest} from './apps/worker/src/client-tools.ts';
import {json,errorResponse} from './apps/worker/src/util.ts';
export default{async fetch(req){try{const body=parseJson(await req.text());
 if(body.op==='schema'){validateToolSchema(body.schema);return json({valid:true});}
 if(body.op==='request'){validateClientRequest(body.request);return json({valid:true});}
 if(body.op==='output'){validateStructuredOutput({type:'json_schema',schema:body.schema},[{type:'message',content:[{type:'output_text',text:body.wire}]}]);return json({valid:true});}
 if(body.op==='call'){projectClientOutput({type:'function_call',name:'exact',arguments:body.wire},[{type:'function',name:'exact',strict:true,parameters:body.schema}]);return json({valid:true});}
 return json({valid:validateToolInstance(body.schema,body.instance)});
 }catch(error){return errorResponse(error);}}};`},outfile:entry,bundle:true,format:'esm',platform:'browser'});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:entry}],compatibilityDate:'2026-10-23'}));t.after(()=>mf.dispose());
  let compared=0;
  function oracle(schema,instance,expected,op){if(!process.env.SCHEMA_NUMBER_ORACLE)return;const wire=`{"schema":${schema},"instance":${instance},"op":${JSON.stringify(op??'instance')}}`;const result=spawnSync(process.env.SCHEMA_NUMBER_ORACLE,[],{input:wire+'\n',encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),String(expected),`Archived Rust: ${wire}`);compared++;}
  t.after(()=>{if(process.env.SCHEMA_NUMBER_ORACLE){assert.ok(compared>20);t.diagnostic(`${compared} exact archived Rust policy comparisons`);}});
  async function check(schema,instance,valid=true){oracle(schema,instance,valid);const response=await mf.dispatchFetch('https://schema.test/',{method:'POST',body:`{"schema":${schema},"instance":${instance}}`});assert.equal(response.status,200);assert.equal((await response.json()).valid,valid,`${schema} ← ${instance}`);}
  async function wire(op,schema,text,status=200){oracle(schema,op==='schema'?'null':text,status===200,op==='schema'?'schema':undefined);const response=await mf.dispatchFetch('https://schema.test/',{method:'POST',body:`{"op":"${op}","schema":${schema},"wire":${JSON.stringify(text)}}`});const result=await response.json();assert.equal(response.status,status,JSON.stringify(result));}
  await t.test('const enum and uniqueness distinguish adjacent integers beyond binary64',async()=>{
    for(const keyword of ['const','enum']){const constraint=keyword==='const'?'18446744073709551617':'[18446744073709551617]';const schema=`{"properties":{"雪/%":{"type":"integer","${keyword}":${constraint}}}}`;await check(schema,'{"雪/%":18446744073709551617}');await check(schema,'{"雪/%":18446744073709551618}',false);}
    await check('{"uniqueItems":true}','[18446744073709551617,18446744073709551618]');await check('{"uniqueItems":true}','[{"n":18446744073709551617},{"n":18446744073709551618}]');await check('{"uniqueItems":true}','[10,1e1]',false);await check('{"uniqueItems":true}','[{"n":10},{"n":10.0}]',false);
  });
  await t.test('bounds integers and multiples compare exact decimal rationals',async()=>{
    for(const [keyword,instance,valid] of [['minimum','18446744073709551616',false],['minimum','18446744073709551617',true],['maximum','18446744073709551618',false],['exclusiveMinimum','18446744073709551617',false],['exclusiveMaximum','18446744073709551617',false]])await check(`{"properties":{"n":{"${keyword}":18446744073709551617}}}`,`{"n":${instance}}`,valid);
    await check('{"properties":{"n":{"type":"integer"}}}','{"n":9007199254740992.1}',false);await check('{"properties":{"n":{"type":"integer"}}}','{"n":9007199254740992.000}');
    await check('{"properties":{"n":{"multipleOf":0.10000000000000001}}}','{"n":0.30000000000000003}');await check('{"properties":{"n":{"multipleOf":0.10000000000000001}}}','{"n":0.3}',false);
    await check('{"properties":{"n":{"multipleOf":18446744073709551617}}}','{"n":36893488147419103234}');await check('{"properties":{"n":{"multipleOf":18446744073709551617}}}','{"n":36893488147419103235}',false);
    await check('{"$schema":"http://json-schema.org/draft-04/schema#","properties":{"n":{"minimum":18446744073709551617,"exclusiveMinimum":true}}}','{"n":18446744073709551617}',false);
  });
  await t.test('provider structured output and strict function validation retain scalar and nested source text',async()=>{
    const schema='{"type":"integer","const":18446744073709551617}';await wire('output',schema,'18446744073709551617');await wire('output',schema,'18446744073709551618',502);
    await wire('call','{"properties":{"n":{"const":18446744073709551617}}}','{"n":18446744073709551617}');await wire('call','{"properties":{"n":{"const":18446744073709551617}}}','{"n":18446744073709551618}',502);
    await wire('output','{"type":"integer","minimum":1e3999}','1e4000');await wire('output','{"type":"integer"}','1e-4000',502);
  });
  await t.test('archived expanded-digit budgets reject astronomical expansion but allow bounded large numbers',async()=>{
    await check('{"properties":{"n":{"minimum":1e3999}}}','{"n":1e4000}');
    await wire('schema','{"minimum":1e1000000}','',400);await wire('schema','{"minimum":1e-1000000}','',400);await wire('schema',`{"allOf":[${Array(20).fill('{"minimum":1e4000}').join(',')}]}`,'',400);
    await wire('schema','{"minItems":18446744073709551617}','');await wire('schema','{"minItems":9007199254740992.1}','',400);await wire('schema','{"multipleOf":0}','',400);
    await wire('output','true','1e1000000',502);await wire('output','{"type":"array"}',`[${Array(20).fill('1e4000').join(',')}]`,502);
    await wire('output',`{"allOf":[${Array(1100).fill('true').join(',')}]}`,`[${Array(16).fill('1e4000').join(',')}]`,502);
    const declaration='{"type":"function","name":"n","parameters":{"minimum":1e4000}}';
    for(const [count,status] of [[65,200],[66,400]]){const request=`{"request":{"tools":[${Array.from({length:count},(_,i)=>declaration.replace('"n"',`"n${i}"`)).join(',')}]},"op":"request"}`;const response=await mf.dispatchFetch('https://schema.test/',{method:'POST',body:request});assert.equal(response.status,status);}

  });
});
