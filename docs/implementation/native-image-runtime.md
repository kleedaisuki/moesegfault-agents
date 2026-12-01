# Native image tool runtime

`apps/worker/src/tools/image.ts` implements the hosted image boundary independently
of the outer model credential. Session resolves the image profile before inference
and persists the binding with the response. Platform work pins an operator profile;
a generic owned OpenAI-family endpoint can use its declared minimal or explicit
capability contract without an operator registry.

## Durable ordering

1. Validate options and declared input-file authority before dispatch.
2. Retain the operation digest, anonymous profile, output-capacity holds, service
   hold, resource hold and private provider-receipt capacity in existing D1 tables.
3. Save `dispatched` before the single generation POST. Upstream idempotency is
   advisory; a missing known result never permits another generation POST.
4. Register each encrypted provider-response frame before its R2 write and parse
   only retained frames. Recovery reprocesses those bytes, not the remote effect.
5. Persist each immutable image candidate before R2 I/O. Register its storage clock,
   promote the owner blob, bind canonical response/event references, then release
   its temporary capacity hold. Space Files are references, not backing objects.
6. Settle the exact known service cost (`generated_image`; zero for BYOK) only after
   materializing the final image. Retain service holds for uncertain upstream costs.

Canonical output items and preview events contain `result:null`/`partial_image_b64:null`
and `_image_blob` references. JSON/SSE delivery hydrates a clone with a newly funded
R2 read and omits private references. Neither provider response bodies nor generated
image bytes belong in the Durable Object journal. Conversation publication owns a
separate strong reference, so deleting a File cannot destroy conversation images.

Known frame receipts use authenticated AES-GCM envelopes in `WORKSPACES`, purpose
`image-provider:<owner>:<operation>:<sequence>:<body-sha256>`. Their D1 descriptors
have a native `key` field and do not masquerade as the original Rust chunk-receipt
format. Completed-operation receipts expire after seven days; uncertain receipts
remain recovery state. `cleanupImageReceipts` understands both native descriptors and original Rust
chunk descriptors. It authenticates owner/operation identity before deriving
legacy object keys. Cleanup bills its actual HEAD reads; R2 DELETE itself is free.

## Acceptance and limits

The implementation supports OpenRouter `/images`, OpenAI `/images/generations`,
OpenAI multipart edits/masks, bounded partial-image SSE, approved anonymous asset
origins, exact USD-to-microUSD conversion, owner-scoped deduplication and public
hydration. The raster boundary inspects PNG/JPEG/WebP metadata and bounded dimensions, as
does the original `ImageReader::into_dimensions()` boundary; pixel decoding is
not part of that contract. A complete malformed-header differential corpus has
not yet been exercised. `recoverLegacyImage` adopts an original in-flight `hosted:image:*` operation
without issuing another generation POST. Session recovery supplies the original
run/round/call execution identity; normal image dispatch also probes that exact
legacy identity before creating a native operation.

## Native acceptance

`node --test tests/worker-typescript/image.test.mjs` passes all nine journeys
(ten Node test results including the parent), using the actual native bundle,
all production D1 migrations, real R2 and SQLite Durable Objects:

- Operator OpenRouter generation charges exactly 18,000 microUSD; an owned unknown
  OpenAI-family endpoint charges zero platform image credit. Unsupported owned
  controls fail before session/fund admission or outer inference.
- The private provider receipt is an AES-GCM envelope, not plaintext image JSON.
  Deleting the generated File leaves the Response's immutable owner blob readable.
  Idempotent replay performs no additional generation POST.
- Two provider previews are retained and delivered as distinct typed SSE events.
- `store:false` produces a fixed one-hour private delivery holder at terminal,
  not permanent Response/event holders or public retrieval authority.
- A wallet-lock fixture keeps unreserved credit at exactly zero. The original
  JSON Response still reads its actual image through the prepaid delivery hold;
  a subsequent unreserved GET fails with 402 without regenerating the image.
- Completed Seedream output without a usage cost uses its fixed quoted fee.
  Authenticated OpenRouter rejection settles zero quantity/cost, while a generated
  but invalid raster still settles its known paid-provider evidence.
- A provider disconnect retains its uncertain image-service hold and returns a
  stable failed image item; retrying the original key never repeats the POST.
- A valid incoming application trace reaches both model rounds and the configured
  image endpoint with the same trace ID and three different child span IDs.

Original delivery R2 reads are reserved before dispatch separately from the
upstream service hold. Canonical items/previews contain `_image_delivery` funding
metadata; only the first creation/observation uses it. Terminal delivery drains
its pending SSE chain before settling the hold. A failed image with no read has a
demonstrably unused delivery hold released only when no ledger entry or observation
exists. This does not release the separate uncertain provider-service hold.


## Original in-flight image recovery

`tools/image-legacy.ts` validates the original service-hold ID, idempotency key,
request digest, admitted timestamp, budget and reservation amount. It reconstructs
Rust struct serialization order for the hold fingerprint and receipt descriptor;
canonical key sorting would produce the wrong authenticated receipt namespace.
Known service usage settles the **same** original reservation and `upstream` ledger
event, not a replacement hold.

Original receipts contain individually AES-GCM-authenticated 1 MiB chunks. Recovery
verifies owner/operation identity, descriptor metadata, every chunk position/length,
then the complete body SHA-256 before decoding UTF-8 and JSON. An existing candidate
keeps its original blob UUID; existing completed artifacts, hosted item IDs and strong
reference identities are reused. The source manifest is left unchanged and a separate
native bridge journals recovery attempts and publication.

`tests/worker-typescript/legacy-image.test.mjs` passes seven original-format synthetic
migration journeys (eight test results including the parent) against real migrated
D1, R2 and Durable Objects: known receipt settlement/replay, split-UTF-8 multi-chunk
recovery, foreign receipt denial, confirmed zero-cost rejection evidence,
never-dispatched release, unknown-effect retention, and funded expiry cleanup. All journeys assert that recovery performs zero provider
requests. Unknown effects produce a stable failure without releasing their original
service hold; only the original durable proof of non-dispatch permits release.

## Closed original Response image history

Original stored Responses use a separate `images` array of
`{item_id, partial_index, blob}` descriptors. Session keeps this original identity
map when reading `response:<id>`; public JSON and replay SSE hydrate clones at
completed image `result:null` and partial-event `partial_image_b64:null` locations.
Native `_image_blob` references remain supported independently, including a native
successor of an original record. Neither representation is written back as base64.
Only Response/list output and typed Response event envelopes are traversed;
arbitrary client tool JSON remains ordinary data.

Observation requires the already-authorized Response owner, a correctly scoped
immutable blob key and ready D1 registry binding, then reads `WORKSPACES` with a
fresh account resource hold. Length, SHA-256 and raster content type are checked;
the 32 MiB public projection ceiling is checked before any image reads. Every
physical read is metered. Image bytes do not depend on include flags; other
public include projection remains unchanged. Invalid original image projection
retains the original public `dynamic_context_admission_failed` error envelope.

`tests/worker-typescript/legacy-image-history.test.mjs` seeds reference-only
original-format closed records and observes the same real SQLite DO/D1/R2 through
archived Rust WASM and the isolated TypeScript Worker. Full GET, explicit include,
complete SSE, cursor replay and final/partial bytes match exactly. Cross-account
access returns 404; foreign-owner descriptors, absent registry bindings, corrupt
R2 bytes and missing R2 objects match original error envelopes. The fixture checks
real R2 metering, zero model/image-generation ledger entries, no outbound provider
requests, and unchanged original output/event/image records after observation.

## Original terminal image handoff cutover

`legacy-image-terminal.ts` distinguishes `prepared` from `transferred`: original
preparation merely copies the canonical image identities and queues a handoff.
The supported known-completed boundary has a prepared stored Response, closed or
absent original observation, exact settled original image service receipt, ready
owner-scoped image assets, and the original funded `image-cleanup:<sha256>` plan.
Conversation-backed and unretained delivery leases remain separate lifecycle
owners; this migration does not reinterpret those states.

Before clearing an original live RunState, terminal adoption validates the original
manifest/service hold and persists a private handoff outbox. Only after durable
RunState clear and the parent reservation's execution-finished marker does it
transfer original `image-execution` holders to the exact original
`image:<sha256([response,artifact])>` Response holder identities. A known canonical
Response with an already-cleared run and queued original handoff enters the same
outbox. An empty execution-holder source is a completed retry, not permission to
recreate a deleted Response holder.

Receipt cleanup HEADs/deletes the actual original encrypted R2 chunks and releases
their registered capacity. Transfer observations retain their D1 row counts and
wall duration before settlement. All this work uses the existing cleanup
reservation and its pinned tariff; no new model/service action or substitute hold
is created. A persisted transfer receipt resumes financial observation/settlement
without repeating the transfer. The completed private outbox remains an idempotency
marker even if a process disappears before the original session queue is drained.
Original Response records, paid image manifests, terminal payloads and previously
published events are not rewritten. Terminal finance retry uses the already
committed adoption authority, not newly drained queues or changed configuration.

`tests/worker-typescript/legacy-image-terminal.test.mjs` runs archived Rust through
an actual paid platform image call (18,000 microUSD) and two original model rounds,
then intercepts the real terminal/end persistence immediately before RunState clear.
It checks the actual prepared-but-untransferred holder state and performs a real
TypeScript cutover. A second case transcribes the original canonical closed format
at the adjacent after-clear boundary using those same real assets, paid receipts
and cleanup hold. Both cases inject process loss after SQL transfer and durable
transfer receipt but before settlement. Cold recovery settles the original hold,
retains exact PNG GET/SSE/public event prefix, preserves all three original paid
ledger rows and old canonical/private source records, drains the handoff once,
and remains identical after another cold activation. A fixture storage gate also
asserts that every attempted transfer follows durable RunState clear.
