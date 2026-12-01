# Native TypeScript Worker migration

The native entry point is `apps/worker/src/index.ts`. The original Rust backend remains the compatibility reference, not a hidden production implementation dependency. A deployable candidate is not a claim of complete behavioral parity.

## Compatibility boundaries

- Keep the D1 schema and SQL-trigger financial invariants. Money is signed SQLite 64-bit microUSD: use `bigint` calculations, decimal string bindings with `CAST(... AS INTEGER)`, and text reads. Do not route financial values through JavaScript `number`.
- Keep all six Durable Object class exports and their existing namespace bindings. Object name derivation, session snapshots, journal keys, and chunk indices are durable API, not internal naming details.
- Encryption is AES-256-GCM through Web Crypto, with unchanged purpose/owner AAD and base64url envelope `1 || nonce[12] || ciphertext || tag[16]`. Hashes used for secret lookup are base64url SHA-256; canonical context hashes are hexadecimal SHA-256.
- The edge authenticates before dispatching owner-bound operations. Native OAuth bearer audience, browser CSRF, same-origin policy, API key boundaries, and downstream provider credential family remain distinct.
- Input-token counting must be exact. The native candidate uses a native provider count endpoint when available; a missing renderer is an explicit `token_count_unavailable`, never a token estimate presented as exact.
- Persist the dispatch fence before external paid work. Once a provider dispatch outcome is unknown, replay the retained identity/error rather than issuing another paid operation. Persist known results before settlement/publication.

## Implementation and verification notes

Feature modules own authentication, management, allowance/model billing, storage, provider protocols, sessions and tools. The Miniflare acceptance harness lives in `tests/worker-typescript`; it runs the actual bundled Worker with all D1 migrations and fetch fixtures, not a parallel route mock.

The migration follows contract-oriented differential checks: reuse the established Rust API journeys and distinguish normative behavior from implementation fixtures. A status-only smoke test cannot establish parity for persistent execution, replay, cancellation, billing, or tool artifacts.

Cloudflare recommends short local-storage initialization and transactional read/modify/write, not holding `blockConcurrencyWhile()` across provider network calls. Alarms are durable, at-least-once execution; each operation must be idempotent. See [Durable Object rules](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/).

Cross-version contract testing detects observable compatibility failures independently of language syntax; see [Putting the Semantics into Semantic Versioning](https://old.patricklam.ca/papers/20.onward.semsemver-submission.pdf). Here the unchanged test journey and stored wire-format fixtures are the executable migration contract.

## Native acceptance checkpoint

The following evidence is local native workerd/Miniflare, with all 31 production
D1 migrations. These are feature receipts, not a whole-system parity claim.

| Surface | Working evidence | Remaining compatibility boundary |
| --- | --- | --- |
| Browser/native/API authentication | Original OAuth callback, ES256 assertion, refresh rotation, CSRF, legacy encrypted session, key revocation, real expiry alarm journeys | No identified gap in the exercised authentication contract |
| Management and prompts | Agent CRUD/CAS, immutable session pin, resume, account/credentials, immutable prompt versions/typed variables/cold replay; 40 actual MiniJinja differential cases | Preserve the original enabled feature set, including rejection of disabled macros/call/loop control, not an unrestricted upstream Jinja language |
| Chat/Responses | Streamed model/tool rounds and exact `[10,10]` charges, SSE cursor replay, keyed create/conflict, typed/rich context recovery; original nine-action Chat observer repair including immutable archived receipts and client abort | Arbitrary legacy active phases are a separate migration boundary below |
| Accounting | Free/paid allowance replacement, concurrent admission, dual holds, exact 64-bit amounts, insufficient-funds no-dispatch, known receipt retry, pending resource finalization, retained R2 interval replay | Full external-operation/resource coverage must be checked at each adapter, not inferred from shared helpers |
| Files/attachments | Raw/multipart upload, owned file IDs, Unicode inline files, foreign-file denial before inference, credential-free remote freeze/replay, original remote-file negative/limit/funding journey, native document transformer | Maximum-size hosted memory and every pre-existing rich extraction format remain workload-specific checks |
| Vector retrieval | Actual 16 MiB upload/ingest with 7,121 visible chunks; PDF extraction, public SDK file-search/citations/replay; quota/escrow, cancellation, generation fencing, fractional retention and per-effect funding | Local AI/Vectorize fixtures do not establish remote service availability or enforce hosted 128 MiB peak memory |
| DeepSeek tokenization/context | Six official prompt hashes/counts, 84 recipe cases, 297 BPE vectors, eleven image cases, 32 exact Rust chunk cases/resumes; public 110K count/catalog/automatic-compaction/cold-replay workflow | Local prefix and funding equality do not fabricate an actual remote provider cache-hit percentage |
| MCP/programmatic | Original discovery and programmatic time/MCP/client/approval/conversation SDK journeys; full-duplex Worker Loader retains one heap across successor epochs; exact tariffs and caller admission | Old live program heaps cannot be reconstructed from a source replay without changing execution semantics |
| WebSockets and branching | Original unfiltered WebSocket journey: origin/auth, official Node SDK, warmup, no-store cache, lane ordering/caps, revocation, steering, disconnect survival and immutable forks | The most recent integration gate must rerun changed Session paths; an older green fixture is not a proof of untouched later code |
| Hosted compute/images | Real isolated daemon/Jupyter execution, checked artifacts and borrowed heap; workspace cancellation/version/branch recovery; image fees/previews/encrypted receipt/no-store delivery; legacy image manifests | Adapter receipt recovery is not automatic recovery of every enclosing legacy Session phase |
| Custom tool input | Native JSON Schema/RE2 validation and Lark completed-input recognizer; 103 original-source grammars / 402 inputs include embedded JSON and parametric state | Corpus coverage is explicit; no universal equivalence claim for all possible schemas/grammars |

The selected standalone Hugging Face `tokenizers-wasm` 1.0.0-rc.3 BPE engine
initializes in 2.388 s locally in workerd; warm short counts take 0–3 ms and a
110,005-token count takes 18 ms. Rendering, policy, persistence and request handling
remain TypeScript. This replaces the slower JavaScript BPE engine, not the exact
renderer or vocabulary. There is no network tokenizer or archived-Worker fallback.
The cold-load/sustained-throughput trade-off and frozen upstream build are recorded
in [the tokenizer implementation note](implementation/typescript-tokenizer.md).

Primary executable receipts are in `tests/worker-typescript/`; local logs are
under `.temp/` and intentionally not source-controlled. The unchanged original
journeys in `tests/worker/` remain the compatibility oracle. An optional native
bundle adapter for the original WebSocket journey preserves its assertion body.

## Remaining product-contract checks

These are the concrete open boundaries at the current checkpoint, not a claim
that the presence of a module establishes semantic equivalence.

| Boundary | Current evidence and remaining requirement |
| --- | --- |
| Legacy active execution: **bounded phases implemented, complex phases still fenced** | Actual archived-Rust → native full-state and unknown-in-flight cold-process checks pass. Retained completion, terminal projection, bounded known compaction, ordinary Conversation publication, caller-function handoffs, file pins and same-bound cold programmatic successors have native recovery fixtures. Unmapped hosted and mixed-authority phases and unsupported native compaction projections remain retained. The phase inventory below distinguishes this from adapter-level receipt recovery. |

Already closed since the earlier checkpoint:

- All five hosted tool families use shared read-only preparation for exact count
  and inference. The native auxiliary journey passes 12 cases including full
  prepared input/catalog equality, retained item references and no Session/File/
  container creation during count. MCP metadata discovery retains its separate
  funded account-I/O boundary.
- The full 16 MiB upload → attach → durable multi-turn FileIngest → embedding/
  upsert/visibility workflow completes in 242,782 ms with 7,121 canonical visible
  chunks and 225 alarm wakeups. This is a different corpus and a broader product
  path than the 16.551-second tokenizer benchmark. Genuine small PDF conversion
  through the native transformer envelope, diagnostics, indexing and source query
  also pass. The initial D1-proxy socket closure was fixture first-alarm contention,
  not a workerd process exit; explicit child observation and controlled first-alarm
  scheduling established the cause without increasing product memory/CPU limits.
- Actual original MiniJinja 3.0.3 versus native workerd comparison passes 40 cases
  after fixing 14 concrete differences: booleans/None, collection representations,
  BTree ordering, Unicode length, dict keywords, escaping, strict undefined members
  and disabled-feature error categories. The original Cargo feature set disables
  macros/call and JSON extras, so rejecting those is preserved behavior, not a gap.
  The reference driver and fixture are checked in, rather than relying on generic
  claims that two interpreters implement the same named language.
- The public 110K context workflow passes exact counts 110,658 and 110,814
  against actual model reservation bounds, stable-prefix catalog continuation,
  historical-only automatic compaction, protected active user/developer items,
  latest instructions/catalog retention and cold keyed replay without another
  dispatch (three generation calls and one summary). The gate exposed and fixed
  nested free-tier admission: automatic compaction borrows its parent's admitted
  resource authority while keeping an independently settled model receipt;
  standalone compaction retains its own admission semantics. No remote cache-hit
  percentage is inferred from these local provider-body assertions.
- The public hosted `file_search` SDK workflow now performs genuine PDF
  extraction/ingest and vector query, two model turns, canonical progress and
  `file_search_call` output, include-controlled results and Unicode citation
  index 10. GET and same-key replay issue neither another model call nor query.
  This closes the former engine-only integration boundary, not the separate
  16 MiB full-limit indexing failure.
- Embedded Lark `%json` schemas and u64 parametric calls / `%if` are implemented,
  including original lexical decimal constraints and ordered properties; they
  are no longer known unimplemented syntax. The expanded original-source corpus
  is retained in `tests/fixtures/lark-conformance.json`; the implementation note
  records the final measured differential count.
- Real isolated daemon + Jupyter execution, artifact download/checksum, retained
  heap borrowing after closing the source Session, cancellation, immutable
  workspace versions, branch snapshots and cold replay have native receipts.
- Native image generation covers exact platform/BYOK charges, encrypted known
  provider receipts, partial previews, immutable artifacts independent of File
  deletion, no-store private delivery and prepaid original delivery at a zero
  wallet. Original encrypted in-flight image manifests recover without another
  provider POST and retain the original finance/item identities.
- All four caller-owned tool families pass the original natural SDK journeys;
  programmatic client successors retain one live Worker Loader heap rather than
  re-executing the program from its source. A completed program handoff followed
  by cancellation retains identical SSE/cancel/GET representations, settles each
  original fee once and releases concurrency without another effect or inference.
- File metadata/delete retain the original economic boundary: no newly invented
  R2-delete debit or fixed 20K hold. Zero-credit deletion remains possible, while
  retained-byte clocks are stopped and pre-existing paid read/write behavior stays.
- Exact vector-retention fractional carry, immutable pending ticks and the
  per-effect file-search funding identities have full-migration D1 recovery tests.
- The original transcript-export assertions cover JSON/JSONL/Markdown, full
  source journal despite provider compaction, context/pinning and headers. The
  actual Responses obfuscation default, stable replay padding and per-observer/
  per-create opt-outs also pass. The complete unchanged helper additionally
  passes ownership/auth, read-only wallet/inactivity/revision checks, disabled
  workspace archive 404 and active-workspace archive 409. The enclosing native
  HTTP checkpoint is 19/19; the separate original rich/typed/known-failure context
  operation gate also passes all three scenarios.
- The original nine-action Chat observer-repair journey passes unchanged: one
  healthy terminal subscription across a 16-second keepalive, simultaneous
  followers, Unicode tool-prefix repair, local completion of missing DONE,
  mismatch/overload, original provider failure and observer-only abort. Native
  incremental SHA-256 retains no ordinary streamed transcript. Old raw terminal
  receipts and bounded old Chat terminals without any Response route survive
  actual Session cold activation and a second cold reload; unknown in-flight
  Chat gets an immutable failed receipt without replaying the provider or
  releasing its unresolved original model/resource funding.
- D1 accounting preserves real repeated-query observations across recovery and
  reduces a product query from 17 to 3 D1 round trips. In the same local Miniflare
  20-query measurement, latency falls from 466 ms / 340 round trips to 121 ms /
  60 round trips, with identical observed row quantities. This is a measured
  change, not a forecast from fewer source lines.
- Actual isolated Jupyter and Bash share the original actor operation gate:
  Python holds the daemon, concurrent Bash sends no POST until Python completes,
  then succeeds without a daemon-409/unknown misclassification. Borrowed execution
  cancellation bypasses the queue and reaches the exact source daemon promptly.
  The real 16 MiB artifact checksum, retained heap, cleanup and zero pending
  observations are exercised independently of the HTTP model fixtures.

### Legacy active-run authority inventory

`legacy-session.ts` interprets the original `RunState` rather than casting it into
the new private execution schema. Recovery always keeps the original payload and
paid-operation identity. The shared finance and adapter recovery code does not
grant authority to issue a new provider/tool call merely because a manifest exists.

| Original durable phase | Native behavior and authority still needed |
| --- | --- |
| No active run; persisted Session/Response/journal/files/finance | Actual exact-source Rust → native migration and cold-process replay are exercised. |
| Provider/compaction dispatched, result not retained | Append the terminal unknown-outcome result above the original reserved SSE high water; retain the original paid hold; end local execution without redispatch. Actual killed-process unknown-provider migration is exercised. |
| Simple retained completion, no hosted/client dispatch, Conversation or attachment authority | Project retained raw native items through the original public allowlist and original round/ordinal IDs; preserve raw receipt/private context separately. Seal server-owned reasoning handles under verified pinned provider authority, never expose vendor fields/ciphertext. Append only missing text/summary suffixes, settle the original model reservation once and retain unknown resource funding. Actual public GET/SSE and second-cold fixtures verify this boundary. Queued input, cancellation, terminal state, native calls and an unprovable mixed original-reference append stay fenced. |
| Retained completion with hosted tools/client mailbox/attachment pins/Conversation | Not automatically adopted. Recovery needs the original registered catalog and transport aliases, per-round dispatch keys, owned pins, pending approval/mailbox state and Conversation lease/generation commit to move together. Adapter-level image/code receipt recovery alone does not establish that transaction. |
| Retained terminal projection without hosted/Conversation/client authority | Reuse the authoritative retained public terminal metadata/body. Retain an existing terminal event or append just the missing one above the old sequence high water. A known original end/worker-segment receipt settles the original resource identity; unknown observations keep their original hold and a durable accounting-only alarm retry. Actual public GET/SSE, cleared local run, billing-pending state, delayed-observation reconciliation and a second cold reload pass with no model/provider dispatch or public-body change. |
| Retained ordinary caller-function terminal before branch/mailbox commit | Exact Rust WASM stopped after committing the original terminal index, while both outward pending arrays were still empty. The native actor checks the original terminal and retained output against its declaration and assistant message before recovering the pending caller call and branch. The identical public terminal and existing SSE are preserved, an incorrect caller ID is rejected without inference, and a correct successor pays for only its own model turn. Second-cold keyed replay does not repeat it. |
| Retained terminal with an already prepared Conversation publication | Adopt the same bounded terminal projection without repeating the append/no-append decision. Persist cleanup before clearing the original run, then release the original writer/capacity generation using its existing `conv-response:<response_id>` account reservation. Durable-format Workerd tests cover failed release, alarm retry, generation mismatch and cold replay with no provider work or duplicate content. Unprepared publication and unrelated hosted/client authority remain outside this adapter. |
| Retained terminal with ordinary file attachment pins | Preserve the same public terminal, save a cleanup receipt, and release only its owner/Session/Response pin identity after canonical run clearing. Failed pin DELETE survives cold alarm retry. Actual Workerd/D1/R2/public file deletion verifies the live pin interlock, source preservation and eventual release, with no separate funding/model operation. Unknown hosted or client execution remains outside this adapter. |
| Retained plain terminal before Conversation publication | Complete the original append/no-append transaction under its original activated writer, accepted revision, capacity generation and funded Session run. Original per-Response receipts recover commit-before-acknowledgment loss without duplicating content. Persist prepared publication before canonical terminal/run clearing; transient publication remains active for alarm recovery. A definite publication rejection follows the original no-append/failed result. Actual Workerd/escrow fixtures verify both outcomes and cold replay with zero provider calls. |
| Completed stored image response with a proven queued handoff | Clear the original run before transferring its existing owned R2 assets. Reuse the exact image-cleanup hold and tariff; an acknowledged transfer never repeats while its accounting is retried. Actual archived cutoffs before canonical clearing and after a persisted transfer receipt preserve the output, published SSE prefix and original paid receipts. Unproven mixed or active image dispatch is not inferred from the `prepared` flag. |
| Completed ordinary terminal after registered Time dispatch | The original nonempty `tool_dispatches` set is only a budget counter. A sealed/end-timed terminal with exact Time call/result journal groups and matching original execution keys can be projected without rerunning the clock. An actual archived-WASM cutoff verifies the original two model charges, exact Time payload and GET/SSE, one successor, and cold replay; a separate unresolved original dispatch remains fenced. Other registered/native/hosted effects are not inferred from that counter. |
| Retained compaction result, plain or same-provider `dynamic_v2` continuation | Reuse the original `compact:n` completion receipt, summary and active user tail; preserve the original run, parent hold, next model event and sequence high water. The native adapter retains protected instructions and active provider frames, emits the requested opaque compaction item, and holds unknown or mismatched bindings in place. Actual cold Session activation continues only once; hosted/client/Conversation authority and unproven legacy native projections remain fenced. |
| Old Chat terminal without a Response route | Reuse the original receipt or prepare it only from an authoritative original terminal/source span. Complete tool groups, ordinary non-workspace state and original financial identity are required. Actual Session cold activation reads existing raw receipts, prepares missing known receipts, preserves exact completion/terminal metadata and excludes previous-run text. Unknown in-flight Chat gets only the original failed unknown-outcome identity, with model/resource holds retained. |
| Admitted/queued but never-dispatched ordinary Responses | Absence of every original model reservation plus durable phase checks proves no effect started. Reuse an existing active parent hold or admit the original queued run ID; preserve exact old request hash and next completion event. For same-bound `dynamic_v2`, preserve exact pending native input and rebased history; prepared history can also be reused after the consumed batch is no longer present. Actual cold continuation and second cold replay pass. Existing model reservations, unproven native boundaries or hosted/Conversation/workspace authority remain fenced. |
| Other tool/authority phase | Retained with a migration diagnostic; no automatic phase translation or new paid work is inferred. Cleanup/publication authority must be mapped for the particular phase. |
| Old programmatic continuation after a cold isolate loss | The bounded same-bound `dynamic_v2` successor adopts the original durable mailbox, returns the archived `program_runtime_expired` program result, and executes only the authorized next model round. Actual Rust→Rust and Rust→TypeScript cold runs compare the raw model input and ledger. A live isolate heap is not serializable source text; re-running an old program to manufacture its heap would not preserve its effects. |

These are current implementation boundaries, not proposed later optimizations.
They prevent a blanket claim of complete legacy in-flight semantic parity even
though new native execution and several specific old receipt formats work.

The reverse direction is also distinct from source archival. Native private
active-run fields in `session.v1` are not an original Rust `RunState`; rebuilding
the archive does not establish that an old binary can read a newly active native
snapshot. Direct rollback across such a run requires an explicit state conversion
or a compatible projection, not merely swapping the entry point. Existing legacy
state readability and forward migration receipts do not prove reverse migration.

The old backend remains under `legacy/` as the readable/rebuildable reference;
the native candidate does not dispatch into the archived Rust/Wasm Worker.
An upstream raster codec or tokenizer library is a separately versioned dependency,
not an archived-backend fallback. The current WebP codec is pinned libwebp 1.6.0;
its source, reproducible build, license and artifact hash are retained with the
native implementation. The JPEG codec separately pins Zune JPEG 0.5.15 and
Zune Core 0.5.3 with a reproducible WASM artifact. All 23 audited
PNG/GIF/JPEG/WebP cases match archived normalized pixels exactly, including
the eight EXIF orientations. The measured JPEG replacement reduces hot
decode time 5.2× (RGB) and 6.3× (grayscale); see
[`native-media.md`](implementation/native-media.md) for the measured boundary.
The standalone tokenizer engine is pinned separately with its Apache-2.0 license,
upstream tarball integrity and binary hash in `apps/worker/vendor/tokenizers/`.
The staging deployment is 5,851.31 KiB uncompressed / 2,852.50 KiB gzip. It
first passed read-only edge checks through a 0% version override, then received
100% of ordinary staging traffic after the tracked in-flight counters reached zero.
Production stayed on the original Worker. See
[`rewrite-compatibility.md`](rewrite-compatibility.md) for the exact build and
the difference between a drained cutover and an active actor migration.
