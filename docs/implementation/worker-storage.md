# Native Worker storage

The implementation is in `apps/worker/src/storage/`. D1 remains the routing,
capacity and financial authority; no replacement metadata schema is introduced.
R2 content remains at its existing owner-derived object keys. The Worker no
longer needs a Rust/WASM adapter to perform these operations.

## Ownership and publication

* Account Space IDs remain `space_` plus SHA-256 of the account ID. Files retain
  the `file-<32 hex>` namespace and the original `space_files` lifecycle. File
  names never become storage object keys.
* Upload byte/file capacity is reserved by a single conditional D1 INSERT before
  a checksummed native R2 PUT. Retained bytes are registered only after successful
  physical publication. An interrupted known upload can be completed by the
  maintenance recovery pass; unknown outcomes are not inferred from HTTP errors.
* Content downloads authorize owner and lifecycle before conditional/range
  handling. Native R2 partial streams preserve backpressure and avoid full-object
  buffering. `If-None-Match`, strong `If-Range`, suffix/open-ended ranges and
  unsatisfiable ranges retain their public contracts.
* Native resource reservations precede chargeable R2 PUT/GET effects. Conversation,
  Vector Store and Container metadata use the shared metered database adapter;
  its journal operates on the unwrapped native D1 binding and does not recursively
  meter itself. Space metadata and File DELETE retain their historically uncharged
  control-plane behavior, including cleanup with no available credit. In particular,
  R2 DELETE/abort-delete does not acquire a new resource hold or add a class-A debit: this
  preserves the existing economic contract rather than changing prices during a rewrite.

## Workspace management operation identity

Management commit/restore forwards the caller's validated `operation_id` to the
same `WorkspaceRuntime` receipt path used by tool operations. It never substitutes
a fresh transport/request ID. The Session serializes management mutation with
admission and closure, refuses closed or active/archiving state, updates its
checkpoint metadata after the operation, and returns the original operation ID.
Commit name and restore version parameters retain the existing byte-counted
contracts; unknown body fields and missing identities are rejected before work.

`tests/worker-typescript/workspace-management.test.mjs` reads original chunked
Session state and saved version/restore receipts. With the archived Rust artifact
available, it first obtains the retained results from that real WASM Worker, then
replaces only the Worker modules and compares the TypeScript results. Repeated
commit/restore and a second cold TypeScript runtime keep those results with no
container binding, external call, new version, usage reservation or model debit.
The inactive container facade used only by the Rust comparator exposes its
constructor's `running=false` check; it implements no execution or archive method.

## Conversations

The Durable Object name is still `<owner>:<conversation>`. The persistent header
is `conversation.v1`; immutable bodies use `item:<id>`, `provenance:<id>`,
`image:<id>` and `admission:<response>`. They retain the original generation-index
chunk format through `persistence.ts`. Pre-capacity headers are adopted from
canonical retained bytes before their next mutation.

Conversation capacity is independent of Space physical bytes. The existing
`conversation_capacity_accounts`, `conversation_capacity_objects` and
`conversation_response_capacity` tables and transition triggers are reused.
`capacity-sql.ts` preserves the original conditional reservation, escrow
allocation, rollback and conversion SQL. A publication intent under
`conversation.quota-publication.v1` records identities before D1 admission.
Immutable bodies and their exposing header publish in one DO transaction. The
canonical header digest decides recovery: a matching target commits capacity, a
matching predecessor removes unpublished candidates before refund, and another
state retains its hold for diagnosis. Visibility DELETE never refunds retained
bodies. Explicit purge removes retained bodies before releasing their allocations.

Response admissions retain immutable item-ID snapshots, a pending writer lease,
capacity generation and idempotent commit receipt. Escrow prepays bounded output
and initial/additional input claims. Terminal publication exchanges that escrow
for retained objects through the original D1 triggers and refunds only the unused
remainder. Image items preserve an independent conversation-artifact strong ref;
public reads hydrate from owner-validated immutable images, not a deleted File.

User JSON passes through `json.ts`, including numeric source metadata. In
particular integer literals beyond binary64 exact range and lexical floating
point values are not rewritten by cloning, hashing or durable publication.

## Retrieval

Vector Store metadata, memberships, batches, extraction records and chunks use the
original D1 tables. FileIngest has the original `file-ingest.key.v1` identity and
an alarm lifetime; D1 leases and phases remain authoritative. Per-effect
`file_search_funding` plans retain the original generation/operation hash identity,
pinned pricing, quantity, call count and quoted amount. Bounded I/O turns and
32-chunk staging batches settle separately from provider embedding, upsert,
conversion and visibility effects. A large source does not spend through a fixed
generation-wide I/O hold; each irreversible effect is funded before dispatch. An embedding with an
unknown submitted outcome is not automatically replayed. Upsert return is not
completion: Vectorize visibility is checked before membership publication.
Exact native DeepSeek token-aware chunk ranges come from `tokenizer/chunks.ts`,
with the original 800/400 default, static overlap, no trimming and UTF-8 byte
offsets; the implementation is differentially checked against Rust text-splitter
0.33.1. The allocated-vector-dimension clock preserves pinned tariffs, fractional
carry, pending receipts and store-specific debt.
Search intersects semantic results with current owner/source/generation D1 state,
combines lexical and semantic reciprocal ranks, and evaluates typed compound
attribute filters. A zero-weight channel must not contribute candidates.
The optional caller resource reservation is shared by direct and hosted queries,
rather than adding an extra query hold or engine at the tool boundary.
`tools/file-search.ts` lowers the native declaration to the original
`__agents_file_search` function schema. Binding preparation is read-only and is
shared with token counting. A retained operation records its binding digest and
query evidence before publication; disconnect/retry never purchases another
query. Only markers backed by that response's owned evidence add `file_citation`
annotations, with Unicode scalar offsets and the original exact citation marker.

Large-source chunk staging uses a resumable token iterator and a per-generation
DO checkpoint. A checkpoint intent records the previous and next tokenizer
cursor before the atomic D1 chunk/cursor batch. Cold recovery chooses the cursor
from canonical `staged_chunks`, resolving a lost acknowledgment without skipping
or duplicating published chunks. Each chunk INSERT itself requires the current live
lease, source hash and unexpired store, so cancellation cannot publish late child
rows while a funding request is in flight. Source SHA and generation bind the checkpoint;
the 20-second staging budget does not force tokenizing the entire prefix again.

The configured embedding model/revision/dimensions/namespace is pinned to the
store and generation. Rich-document extraction reuses `attachments.ts` and its
native Workers AI conversion envelope rather than maintaining a second codec.

## Reproducible acceptance

`node --test tests/worker-typescript/storage.test.mjs` exercises real migrated D1,
R2 and SQLite Durable Objects with synthetic external AI/Vectorize bindings:

1. Native raw checksummed upload, owner-scoped metadata and conditional/range read.
2. Owned upload -> Vector Store attachment -> background actor ingestion ->
   visible semantic/FTS retrieval.
3. Idempotent conversation creation, metadata/items and cross-owner denial.
4. Exact numeric JSON through durable round trip.
5. Response admission -> output-capacity reservation -> activation -> idempotent
   commit, asserting escrow conversion and zero remaining reserved bytes.
6. Visibility deletion, physical purge and actual File deletion.
7. Source deletion during an in-flight embedding fences subsequent Vectorize
   submission and settles known costs; zero-credit File DELETE adds no debit.

`node --test tests/worker-typescript/storage-product-boundaries.test.mjs` also
passes the complete 16,777,216-byte raw-upload journey through actual FileIngest
alarms, resumable staging, per-effect financial holds, embedding/upsert and the
query visibility barrier. The measured local run published all 7,121 chunks in
242,782 ms across 225 alarm pokes, including the original two-second scheduling
delays. The fixture now accelerates only those alarm delays; it does not bypass
leases, capacity, financial observations, chunking or publication. The source is
a repeated 74-byte English line with actual newlines; AI embedding and Vectorize
are deterministic external-binding fixtures, not remote-service performance data.

The same journey constructs a valid 606-byte PDF, sends the native AI conversion
envelope to a local `pdftotext` service, indexes the actual extracted text and
finds its source through hybrid search. It checks retained conversion diagnostics.
The public OpenAI SDK then exercises a two-round BYOK Responses file-search call,
native progress and citation SSE, Unicode scalar citation offsets, include
projection, and same-idempotency-key replay without another provider or query
effect. `STORAGE_PRODUCT_SOURCE_BYTES=4096` runs the identical public path with a
small source for focused integration checks.

These local journeys do not establish a remote staging rollout or enforce the
production isolate memory limit. The large helper and full product measurements
are separate: helper memory samples do not establish a full Worker memory bound.

## Platform references

The runtime choices follow the native platform contracts rather than assumptions
about a single-threaded language: asynchronous DO work can interleave, so the
actor serial gate spans its full mutation protocol and explicit storage
transactions publish related keys together. See [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/).
Vectorize upserts enqueue asynchronous mutations; completion waits for observed
vectors and never equates a mutation receipt with index visibility. See the
[Vectorize client API](https://developers.cloudflare.com/vectorize/reference/client-api/)
and [insertion best practices](https://developers.cloudflare.com/vectorize/best-practices/insert-vectors/).

The ranking mechanism follows [Cormack, Clarke and Büttcher's RRF paper](https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf):
rank contributions use `weight / (60 + rank)` instead of mixing incompatible
raw BM25 and vector similarity scales. The local API additionally preserves its
existing maximum-score normalization, zero-weight behavior, threshold and stable
chunk-ID tie break. This is a compatibility choice, not a claim that this corpus
has reproduced the paper's retrieval-quality results.
