import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

function padding(seed, response, sequence) {
  const id = Buffer.from(response),
    length = Buffer.alloc(8),
    serial = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(id.length));
  serial.writeBigUInt64BE(BigInt(sequence));
  const digest = createHmac("sha256", Buffer.from(seed))
    .update(
      Buffer.concat([
        Buffer.from("agents.responses.obfuscation.v1\0"),
        length,
        id,
        serial,
      ]),
    )
    .digest();
  return digest.toString("hex").slice(0, 16 + (digest[0] % 17));
}

test("native workerd HMAC projection, legacy persisted entropy and independent observer contexts", async (t) => {
  await mkdir(".temp", { recursive: true });
  const directory = await mkdtemp(path.resolve(".temp/obfuscation-")),
    entry = path.join(directory, "worker.js");
  await build({
    stdin: {
      resolveDir: path.resolve("."),
      contents: `
import{Obfuscation,responseObfuscation,generateObfuscationSeed}from'./apps/worker/src/obfuscation.ts';
import{parseJson,stringifyJson}from'./apps/worker/src/json.ts';
function json(value){return new Response(stringifyJson(value),{headers:{'Content-Type':'application/json'}})}
export class EntropyHarness {
 constructor(state){this.state=state;}
 async fetch(req){const input=parseJson(await req.text());if(input.mode==='inspect')return json({seed:await this.state.storage.get('response-obfuscation:'+input.response)});
 const response={id:input.response};const observers=await Promise.all(Array.from({length:8},()=>responseObfuscation(this.state.storage,response)));
 const event={type:'response.output_text.delta',sequence_number:4,delta:'hello'};
 return json({events:await Promise.all(observers.map(observer=>observer.project(event,true))),canonical:event});}
}
export default{async fetch(req,env){const wire=await req.text(),input=parseJson(wire);
 if(input.mode==='legacy'||input.mode==='inspect')return env.ENTROPY.get(env.ENTROPY.idFromName(input.response)).fetch('https://entropy.test/',{method:'POST',body:wire});
 const first=new Obfuscation(input.seed,input.response),event=input.event;
 if(input.mode==='reset'){const next=new Obfuscation(input.next_seed,input.next_response);return json({parent:await first.project(event,true),successor:await next.project(event,true),parent_replay:await first.project(event,true),canonical:event,private:JSON.stringify(first)});}
 return json({enabled:await first.project(event,true),disabled:await first.project(event,false),replay:await first.project(event,true),canonical:event,generated:generateObfuscationSeed()});}}
`,
    },
    outfile: entry,
    bundle: true,
    platform: "browser",
    format: "esm",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: entry }],
      modulesRoot: directory,
      compatibilityDate: "2026-10-23",
      durableObjects: {
        ENTROPY: { className: "EntropyHarness", useSQLite: true },
      },
      resourcePersistencePath: path.join(directory, "storage"),
    }),
  );
  t.after(() => mf.dispose());
  async function invoke(value, raw) {
    const response = await mf.dispatchFetch("https://obfuscation.test/", {
      method: "POST",
      body: raw ?? JSON.stringify(value),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return { value: JSON.parse(text), text };
  }
  const seed = Array(32).fill(7),
    event = {
      type: "response.output_text.delta",
      sequence_number: 4,
      delta: "hello",
    };
  const { value } = await invoke({ seed, response: "resp_one", event });
  assert.equal(value.enabled.obfuscation, padding(seed, "resp_one", 4));
  assert.deepEqual(value.enabled, value.replay);
  assert.ok(!("obfuscation" in value.disabled));
  assert.deepEqual(value.canonical, event);
  assert.equal(value.generated.length, 32);
  assert.equal(value.generated[6] >> 4, 4);
  assert.equal(value.generated[22] >> 4, 4);
  assert.equal(value.generated[8] >> 6, 2);
  assert.equal(value.generated[24] >> 6, 2);
  const unicode = await invoke({ seed, response: "resp_雪🐾", event });
  assert.equal(
    unicode.value.enabled.obfuscation,
    padding(seed, "resp_雪🐾", 4),
  );
  const legacy = await invoke({
    seed,
    response: "resp_one",
    event: { ...event, obfuscation: "legacy-random-padding" },
  });
  assert.equal(legacy.value.enabled.obfuscation, "legacy-random-padding");
  assert.equal(legacy.value.replay.obfuscation, "legacy-random-padding");
  assert.ok(!("obfuscation" in legacy.value.disabled));
  assert.equal(legacy.value.canonical.obfuscation, "legacy-random-padding");
  const nonDelta = await invoke({
    seed,
    response: "resp_one",
    event: {
      type: "response.completed",
      sequence_number: 5,
      obfuscation: "legacy",
    },
  });
  assert.ok(!("obfuscation" in nonDelta.value.enabled));
  const reset = await invoke({
    mode: "reset",
    seed,
    response: "resp_one",
    next_seed: Array(32).fill(8),
    next_response: "resp_two",
    event,
  });
  assert.equal(reset.value.parent.obfuscation, padding(seed, "resp_one", 4));
  assert.equal(
    reset.value.successor.obfuscation,
    padding(Array(32).fill(8), "resp_two", 4),
  );
  assert.deepEqual(reset.value.parent, reset.value.parent_replay);
  assert.equal(reset.value.private, "{}");
  const exact = await invoke(
    undefined,
    `{"seed":${JSON.stringify(seed)},"response":"resp_one","event":{"type":"response.output_text.delta","sequence_number":18446744073709551615,"delta":"exact"}}`,
  );
  assert.equal(
    exact.value.enabled.obfuscation,
    padding(seed, "resp_one", 18446744073709551615n),
  );
  assert.match(exact.text, /"sequence_number":18446744073709551615/);
  const float = await invoke(
    undefined,
    `{"seed":${JSON.stringify(seed)},"response":"resp_one","event":{"type":"response.output_text.delta","sequence_number":4.0,"delta":"float"}}`,
  );
  assert.ok(!("obfuscation" in float.value.enabled));
  const stored = await invoke({ mode: "legacy", response: "resp_legacy" }),
    inspected = await invoke({ mode: "inspect", response: "resp_legacy" }),
    reloaded = await invoke({ mode: "legacy", response: "resp_legacy" });
  assert.equal(inspected.value.seed.length, 32);
  assert.equal(
    new Set(stored.value.events.map((event) => event.obfuscation)).size,
    1,
  );
  assert.deepEqual(stored.value.events, reloaded.value.events);
  assert.equal(
    stored.value.events[0].obfuscation,
    padding(inspected.value.seed, "resp_legacy", 4),
  );
  assert.ok(!("obfuscation" in stored.value.canonical));
});
