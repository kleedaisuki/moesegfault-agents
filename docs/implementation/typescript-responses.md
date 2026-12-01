# Native Responses runtime invariants

The TypeScript runtime lives in `apps/worker/src/{responses,session,provider}.ts`.
Its compatibility reference is `legacy/crates/agents-worker/src`, not an upstream
provider's incidental acceptance of a similar request.

## State ownership and publication

- D1 `response_routes` owns account-scoped routing and request-key uniqueness.
  It is reserved before session admission or provider submission. A reused key
  must compare its original canonical request hash before observing or executing.
- The Session Durable Object owns response contents, execution receipts, source
  journal, pending client calls, and event sequence. Response routing is never a
  replacement for that canonical state.
- `session.v1` and `journal:<ordinal>` use the original chunk generation/index
  format. New native response records use `typescript.response:<id>`; reads fall
  back to original `response:<id>` records without invoking a provider.
- A provider result is retained as `completion_receipt` **before** settling its
  completion hold. Usage application and output publication have separate durable
  markers, so malformed paid output still reports known usage and a recovery
  never calls the provider to reconstruct a paid answer.
- Unknown submissions keep their completion funding. Cold observation terminalizes
  the response explicitly; it does not manufacture a zero-cost result or retry an
  unknown effect. Original Rust active-run payloads have a separate migration
  fence and must not be cleared as if they were an empty native run.

Events enter canonical storage before fanout. Each observer has an independent
ordered delivery chain and last-delivered sequence. Image hydration and HMAC
obfuscation are projections on that chain; neither changes canonical events.
Projection flags are per observation, not durable mutations of response output.

Responses retain a replay window of at most 65,536 events and 16 MiB of canonical
event bytes. Capacity pressure evicts an amortized quarter-prefix rather than
failing a long run before it can publish its terminal event. A single event over
16 MiB is rejected before changing the retained log or sequence clock. A cursor
preceding the retained first sequence returns `410 event_cursor_expired`; complete
Response retrieval remains independent of replay retention.

Publication uses a durable last-sequence watermark, not an array index that
changes under prefix eviction. Old `published_events` snapshots are translated
before their first eviction. Pending frames evicted within an unsaved batch are
still delivered to attached observers after the retained snapshot commits. A
binary search selects only the newly committed retained suffix, merging it with
those pending evicted frames without scanning or sorting the full log on each
flush. Every successor Response starts a fresh sequence/publication clock.
The actual-workerd `response-retention.test.mjs` exercises the full count and
byte boundaries, cold replay, global observer admission, legacy publication
snapshots, and a one-frame flush over 65,536 retained records that reads at most
40 sequence keys rather than scanning the entire history.

Public retrieval accepts `starting_after` only with `stream=true`; the direct
events path takes `after`. Both validate the original unsigned 64-bit cursor,
include aliases and obfuscation flag before looking up the response. Input-item
pagination accepts either `before` or `after` in the selected order, rejects a
foreign cursor rather than resetting it, and returns the original stored input
pages. The authenticated public fixture dispatches the same thirteen requests
to the archived Rust and TypeScript workers on the same retained records. It
compares full JSON bodies and the exact replay suffix, including invalid query
errors and terminal `store:false` behavior.

Source journal pages retain the original 256 KiB target measured as UTF-8
serialized `{sequence,message}` entries plus one separator byte per entry.
Forward cursors consume from the boundary; tail/before cursors consume backwards
then return ascending source order. The first record is always returned even
when it alone exceeds the target, so a large accepted message is neither split
nor stranded. Cursor direction and limit fields may each occur once; empty or
cross-Session cursors and non-decimal limits preserve the original rejection.

Only the small `/view` representation has a conditional validator; journal pages
retain their original no-ETag contract. Its digest uses canonical public JSON,
counts the immutable source journal rather than the compacted working context,
and includes pending client handoffs and archive preparation. Both direct actor
reads and authenticated management reads apply weak `If-None-Match` comparison,
including comma-separated validators and `*`, with `private, no-store` caching.
`session-views.test.mjs` swaps the exact archived Rust and native modules over the
same SQLite actor state and checks page bodies, oversized Unicode records, view
values/ETags, conditional 304s and public API pages within the CLI body budget.

## Execution identity versus transport identity

A provider may reuse a call ID on a later model round. Private operation identity
therefore includes funded run and model round, while public `call_id` and matching
provider tool-result IDs retain their protocol meaning. Public pending-client
calls are recorded explicitly; cumulative server-executed call IDs must not
silently erase a later caller-owned handoff.

The resource run is admitted before remote tool discovery. Each model round has
its own completion hold, and resource settlement waits until terminal accounting
and retained-conversation publication are complete. Frozen pricing belongs to the
admitted hold. Monetary arithmetic and upstream decimal costs must not pass
through binary floating-point before microUSD rounding.

## Provider context and public source are different data

`response.messages` retains the private model continuation. The source journal
contains logical names and user-visible tool outcomes. It must not echo the
TypeScript-only `_native_item` alongside the same logical content, nor replace
source history with a compacted provider window.

Native context planning is shared with input counting. Registered Agent tools
use a fixed callable dispatcher; changing instructions or schemas appends owned
configuration/runtime frames instead of changing already-submitted provider
prefixes. History positions are explicit metadata, never guessed from text a user
could reproduce. Deferred tools are authority only after an authenticated
search-output witness is retained in the current window.

The shared JSON codec preserves numeric spellings and large integer source bytes
inside arbitrary native items and schemas. Count, persistence, hashing, cloning,
and the actual submitted provider body must use that same codec.

## Continuation and branch boundaries

Latest-head continuation reuses a warm Session. Historical, cross-Agent, or racing
continuations admit deterministic child sessions from the parent's immutable
context, configuration and workspace snapshot. A keyed replay is observed **before**
re-evaluating that branching decision; otherwise a successful continuation retry
would fork and regenerate its answer merely because its parent is no longer head.

A programmatic client handoff seals a completed public response but leaves one
funded native JavaScript execution alive. Successor responses commit an immutable
mailbox acceptance before waking that original execution, receive their own usage
baseline, and do not forward nested client results as unrelated provider calls.
Cancellation or lost native channels cannot rewrite an already-completed parent.

Steering has a different clock boundary: acceptance advances the user-input clock
once. An automatic successor at a later server-tool boundary uses that recorded
acceptance rather than refreshing the idle deadline a second time.

### Original Rust stored branch boundaries

`legacy-branch.ts` reads the original `branch_point` rather than reconstructing
historical context from a public response or the current Session tail. It checks
the source Session, canonical pinned hash and immutable journal endpoint, applies
the retained source exclusions, and retains the original configuration (including
an explicit absent configuration), discovery and outstanding client call IDs.
User messages accepted during an incomplete tool group are deferred until after
the matching client result. User-provided system/developer messages retain the
separate original `history_instructions` metadata. Legacy descendants render their
original `Historical {role} instruction` blocks in the first system message rather
than introducing new later privileged-message roles. Ordinary new TypeScript
requests keep their existing native rendering.

An original sealed workspace archive becomes the existing native immutable branch
seed. An unsealed workspace or live programmatic heap requires its corresponding
conversion and is not replaced by today's workspace or source text. Such
continuation diagnostics do not prevent reading the original
public terminal body and SSE events. Original canonical terminal event objects
are reused for public GET, while include/hydration remains a projection.

`tests/worker-typescript/legacy-branches.test.mjs` runs the exact archived WASM on
real local D1/DO storage, creates a first answer and a later client function call,
then replaces only Worker modules. It checks exact original public terminal
objects, a missing-result rejection without provider work, one accepted original
client result, and an earlier fork after another cold native activation. The
fork retains the protected developer policy with the same first-system-message
bytes and role placement and excludes later calls, results and answers. Four
original/admitted provider actions produce four model ledger rows.

Closed original native history has a separate bounded adapter in
`legacy-native-branch.ts`: same Agent and pinned provider binding, empty workspace
and no hosted/MCP/programmatic or pending-call authority. It reads the original
private generation through the batched chunk reader, selects the retained window's
protected positions plus suffix, and rebases original configuration/runtime
positions while preserving their digests. Rust kept its dynamic platform prefix
outside this private history; the adapter prepends it and offsets positions once.
Raw reasoning and vendor ciphertext stay in trusted continuation messages, never
in public output. Existing opaque public handles remain unchanged.

Agent/pin/provider identities are checked before cross-Agent child import, before
each descendant inference and when a caller reuses Session history without an
explicit predecessor. Count/compact supplies the destination Agent to the internal
context route before it may read native history. Nonstored history requires its
existing live connection for branching and cannot be exported through the unleased
count/compact context route.

The exact archived Rust fixture `legacy-native-branches.test.mjs` generates a raw
reasoning/message pair, submits its ordinary Rust continuation, then replaces
modules and submits the same logical request from the original earlier boundary.
The two provider `input` arrays are deeply equal, including raw private reasoning,
context frames and their ordering. Cross-Agent generation/count/compact imports
no child and dispatches no provider work. After an actual cold restart with a
changed BYOK destination, predecessor-based generation, implicit Session reuse
and counting all reject before provider I/O; retained public GET still matches.

### Original caller-tool terminal publication

The original ordinary provider path persists a local caller function handoff as
`run.terminal` before `commit_response` computes `awaiting_calls`. Its previously
sealed branch point can therefore still have an empty `pending_calls` array even
though the paid terminal output and last assistant message contain the caller
function. An empty pending array at this boundary is not proof of no handoff.

`legacy-caller-terminal.ts` accepts this bounded successful case only when the
same-ID original completed terminal has the exact output being published, the
unresolved last-assistant calls match the request's caller function declarations
and public IDs/names/arguments, and no registered/hosted/native/workspace or live
mailbox authority exists. It completes the original commit's deterministic
pending-call projection and preserves the immutable branch/journal identity.
It does not execute a tool or infer a new terminal outcome. The existing terminal
finance and cleanup code retain their original receipts and funding behavior.

`legacy-caller-terminal.test.mjs` runs the exact archived WASM with a fixture-only
storage facade. After the original `session.v1` index containing `run.terminal`
and `ended_at_ms` has been durably published, its put awaits an injected barrier.
The captured state demonstrates both pending arrays are still empty; no terminal
flags are fabricated. Replacing modules then preserves the original public body,
caller ID and retained SSE prefix. One explicit caller result buys one successor
model action, and a second cold activation plus keyed replay buys none.
The management assertion uses the original lightweight `/view` normalized
`{call_id,name,arguments}` projection; the full `/status` contract has no
`pending_local_calls` field. Durable `ToolCall` storage and that public view are
distinct representations.

## Dedicated credentials and private projections

MCP declaration headers and authorization are sealed before response persistence
and omitted from public declarations. A successor authorization refresh discovers
under the **new** response identity before rebinding credentials to the original
one-use operation. Private tools, canonical artifact references, and provider
continuations are never directly serialized as a public response.

See `tests/worker-typescript` for executable native journeys, including actual
Rust artifact-to-TypeScript state swaps, real workerd process death, strict SDK
wire validation, retained programme heaps, and real workspace/Jupyter execution.

## Native item authority and hosted retrieval

Private native output is retained before terminal public publication. Public
reasoning handles are owner-, Agent-, pin-, and provider-binding-scoped; public
item IDs alone do not grant access. Conversation restoration uses persisted
server provenance rather than caller-supplied item fields. Unsupported or foreign
references are rejected before admitting a new Session. The actual Worker SDK
journey covers opaque reasoning, retained vendor messages, exact counting,
tampering, ownership, and trusted Conversation continuation.

Hosted retrieval retains its canonical search result before returning evidence to
the model. Public search progress precedes query execution; file citations are
attached to actual generated output-text parts, with Unicode code-point offsets.
Citation event identity is independent of part replacement during terminal native
reconciliation. Response observation strips search results unless requested by
`include`; stripping never mutates retained evidence or provider continuation.

The focused public retrieval acceptance uses a genuine PDF parser, owned file
upload and ingestion, retained vector records, two native Responses model rounds,
SDK streaming, file-search progress, Unicode citation offset 10, default result
omission, and keyed replay with unchanged provider/query counts. Its size selector
`STORAGE_PRODUCT_SOURCE_BYTES=4096` isolates the public retrieval flow; the same
fixture defaults to the separate 16 MiB ingestion boundary. Results are retained
under `.temp/storage-product/result-<source-bytes>.json`.

A real WorkerLoader cancellation journey also checks a completed programmatic
handoff remains byte-for-byte unchanged through cancellation and later GET, while
its original funded execution ends and all reservations settle. No successor is
invented merely to publish late private runtime cleanup.

### Known legacy compaction boundary

`legacy-compaction.ts` adapts the archived Session's `pending_compaction`
accounting/projection boundary without requesting another summary. The bounded
adoption requires a plain, already-admitted response with no native history,
stored instruction transitions, hosted/registered/discovery tool authority,
Conversation lease, queued input, terminal projection, or explicit compaction
item policy. `legacyCompactionBlocker` names excluded boundaries instead of
silently replacing their authoritative state.

For this boundary, the existing `completion:<old-run>:compact:<old-count>` model
reservation is settled idempotently. The parent run's original resource hold,
run identity and request hash remain live; adoption never calls `endExecution`,
`finishRun`, or a new run reservation. The durable adoption receipt precedes
accounting so replay can finish settlement without dispatch. Portable context is
replaced exactly as the old code did: original first system message, a user
message beginning `Earlier session context (summary):\n`, then the exact saved
active turn (or the last user turn if no saved tail exists). Context counters
reset, compact count advances once, and `compaction_source_end` records the
unchanged original journal length.

The continuation descriptor separates that old portable system message from the
native backend's provider-level instructions, preserves effective request
instructions, the old `model_round_base` completion-event mapping, accumulated
usage minus response `usage_base`, and the reserved event-sequence high-water
mark. `source_messages` starts empty because the old active user is already in
the immutable journal. It is not a new user request. The real D1/SQLite-DO test
`tests/worker-typescript/legacy-compaction.test.mjs` settles the original summary,
replays adoption, then dispatches one actual provider continuation with the
original hold and event identity. No second summary or parent run is created.

The remaining intentionally fenced legacy compaction boundaries are native
history replacement (including live configuration/runtime positions), explicit
sealed compaction output/events, pending or previously issued tool authority,
Conversation execution, incomplete/invalid summary projection, missing financial
receipts, and any already-reserved next model completion. Those require their
own authoritative replay contracts; this adapter does not mark them resumed.
The source contract is `legacy/crates/agents-worker/src/session.rs` around
`pending_compaction`, `session_context_management.rs::ActiveTurn`, and
`session_native.rs::replace_native_after_compaction`.

Streamed caller-owned computer, local-shell, shell, and patch items use a
non-validating nested field projection before entering any public output slot or
SSE event. The final paid completion still owns declaration, argument, and status
validation; malformed partial calls cannot move validation ahead of known usage
settlement. Private native receipts retain the original provider object for
continuation, including vendor fields that are absent from all public projections.

### Chat terminal receipt codec and followers

`chat-receipts.ts` preserves `session_chat_receipts.rs::Receipt` version 1 under
`chat:terminal:<run_32hex>`, using the shared lossless JSON/chunk codec. Receipts
store the immutable journal range and final assistant index, not copied output
text. Completion metadata omits only `choices[0].message`; read reconstructs the
portable Message (including extras) from its fixed index and concatenates only
assistant string content inside the committed span. A later run cannot leak
into a prior receipt. Unknown outcomes remain failed terminal frames with no
fabricated completion or success choices. Missing old source spans deliberately
produce no receipt. Query admission accepts only no query or literal
`stream=true`; empty/encoded/duplicate parameters are not equivalent.

The volatile registry matches the archived limits: 32 terminal followers per DO,
8 per run. It emits comment-only 15-second keepalives and the private
`x-agents-internal-observer: chat` transport: one `agents.json` event containing
`{status,body}`, then `[DONE]`, bounded to 32 MiB for its JSON envelope. Snapshot
and registration must share the Session's persistence serialization. Preparing
or writing metadata does not publish; `publishCommitted` is called only after
the canonical completed Session/journal commit. Active runs hide prepared
receipts. Invalid receipt JSON becomes permanent observation unavailability;
storage failures remain retryable failures rather than invented absence.

`tests/worker-typescript/chat-receipts.test.mjs` exercises the codec and actual
streaming DO registry, including both limits, immutable spans, metadata size,
unknown outcomes, strict queries, and commit-before-publication ordering. Public
session-scoped `chat-runs` routes remain absent; this is a private rendezvous for
observer repair, not a new public execution API.

### Ordinary Chat and original-state recovery

Both public Chat Completions and Session message append use `forwardChat` and
the same edge relay. Native Chat has its own `run_<32-hex>` execution identity;
the private Responses projection is not substituted for that Chat identity.
The original final assistant message is the JSON completion, while observation
repair concatenates only assistant text within the fixed accepted source span.
An interrupted observer neither reposts input nor changes the model/tool identity.

The Session prepares the immutable receipt before clearing the canonical run and
publishes followers after the durable Session/journal commit. The read/register
and final commit/publication boundaries share the short Session serialization;
no provider call or task-duration wait is held inside that lock. Internal receipt
reads retain the original independently funded Session-owned `maintenance:`
operation and `chat.observe` durable-object wall measurement. They neither occupy
the active model concurrency slot nor charge the entire subscriber task duration.

`legacy-chat.ts` reuses retained original `chat:terminal:<run>` receipts, or
prepares the same receipt from an authoritative original Chat terminal and its
known source span. This does not invent a Response route. Complete tool/result
pairing is required; unresolved tool/client input and workspace/compaction
authority stay fenced. Original known end/worker-segment accounting uses the same
`legacy-finance.ts` recovery as Responses terminals. Pending observations retain
the original hold and retry accounting independently of the immutable public
answer. A dispatched old Chat with no retained result gets a durable failed
unknown-outcome receipt, never a completion or model charge reconstructed from
partial text. Original payload and model/resource funding remain retained.

The unmodified nine-action `runChatRecoveryJourney` executes against the native
Session/edge with only its test-entrypoint adapter changed. It verifies a healthy
16-second terminal subscription/keepalive with one recovery GET, simultaneous
followers and finish races, Unicode/tool-prefix suffix repair, terminal-without-
DONE requiring no lookup, mismatch, overload without amplification, original
provider failure, immutable archived receipts and caller-abort cleanup. Each of
the nine controlled provider actions executes once. The actual original-state
fixtures additionally read an old stored receipt and prepare a missing terminal
receipt without a Response route, preserve a previous-run exclusion and a second
cold load, and recover an unknown in-flight Chat with zero provider/model replay.

Executable receipts: `chat-recovery.test.mjs`, `chat-receipts.test.mjs`,
`chat-relay.test.mjs`, `legacy-terminal.test.mjs`, and
`legacy-chat-unknown.test.mjs` under `tests/worker-typescript/`.

### Retained native completion is not public output

The archived `provider_responses.rs::NativeTurn` explicitly retains private
provider-native output, including unknown vendor fields and opaque reasoning.
Its `parse` function clones the raw output array; public IDs/allowlists are applied
later by `session_native_output.rs::project_native_output`. Treating a retained
`pending_completion.native.output` as already-public would therefore disclose
private fields and invent provider-supplied public identities.

The bounded known-completion adapter now uses the same typed public allowlist and
`item_<response>_<original-run-round>_<ordinal>` identities. Original streamed
public prefixes remain intact, with only missing text/summary suffixes and final
events appended above the original sequence reservation. The logical Session
journal appends the original single portable `completion.message`; the private
working provider context separately retains the original native items verbatim.

Opaque reasoning authority uses the pinned original provider context, resolved
locally without a model call. Existing native history bindings must agree. Raw
paid items are persisted under immutable native references before a server-owned
`mnri1` handle is sealed; provider ciphertext is never copied into the public
`encrypted_content` field. Existing complete original references are verified
against pinned context and raw digests and reuse their first durable ciphertext.
An incomplete mix of original-generation references remains fenced rather than
guessing a private history append. Unverified old adoption artifacts are not
served as if they had passed this projection.

The actual workerd helper fixture proves nested item/part/citation/logprob
extensions stay private, the raw paid receipt remains unchanged, and the sealed
handle opens to its exact original private reasoning item. The real cold Session
fixture additionally checks public GET and SSE with explicit reasoning include,
default include omission, canonical IDs, source journal, one original model debit
and a second cold replay with byte-identical opaque authority. See
`legacy-session.test.mjs` and `legacy-terminal.test.mjs`.

## Explicit context-management compaction

A nonempty `context_management` compaction policy uses its absolute minimum token
threshold and requires exact prepared input counting. Its summary is a separate
completion receipt on the existing funded run, not another concurrency slot.
Only cache/service controls enter the summarizer: generation-only private dynamic
context metadata cannot be reused against a different summary input.

The working view preserves caller system/developer instructions and the current
continuation tail, while storage-owned configuration/runtime positions are rebuilt
from their authenticated metadata. The source journal remains unchanged. Explicit
compaction emits one portable `mcmp1` item under the original canonical
`item_<run>_<u64-max-minus-compaction-round>_0` identity. Its usage and output are
journaled once before the final generation; retries reuse the summary receipt.
The actual context-capacity journey verifies capacity admission before both paid
calls, actual-byte conversion/refund, metadata deletion, physical purge, cold
Response preservation, and exactly two settled model ledger entries.

### Retained native compaction at a language cutover

`legacy-compaction.ts` checks the original `compact:n` completion hold and
independently proves that the next model operation was not reserved. For a
native dynamic history it verifies the original provider binding before using
private items. The replacement puts the protected historical instructions and
retained summary before the exact active user item, then copies only the active
configuration and runtime frames in their original order. Their positions move
to the replacement input without changing their original digests. The source
journal remains immutable. The actual transport is bound again before dispatch.

When the original request asked for a compaction item, recovery seals the old
owner-bound state and emits the two item events above the reserved sequence
range. The durable adoption keeps the first ciphertext. Accounting and later
inference use the original run, summary receipt, and next-model event identities.
An already processed explicit threshold does not buy a second summary unless
the source advances.

The real Workerd cold-activation fixture uses the archived chunk and financial
formats with a superseded configuration frame and protected developer input. It
checks exact submitted input and exact-count input, the sealed handle's
authenticated plaintext and event sequence, one original summary charge and one
continuation charge. A second cold activation keeps the first ciphertext. A
mismatched provider binding sends neither a count nor generation and leaves the
original durable run in place.

When an archived Worker artifact is available, the same serialized initial
state is run through the exact Rust Worker on a separate storage copy. The two
runtimes submit the same provider input and settle the same model event IDs and
amounts. Their randomly encrypted compaction handles authenticate under the
same ID and decrypt to identical state. This test revealed that the old
`response_head` was already advanced at admission. The native takeover tracks
actual journal publication separately so the already visible head does not run
ahead of the final result or suppress its journal append across restarts.

### Never-dispatched legacy Responses

`legacy-undispatched.ts` adopts ordinary queued/admitted Responses only when
both the durable lifecycle and financial evidence agree that no provider or
tool effect has started. It checks **all** completion reservation keys for the
original run, not just a volatile `provider_in_flight` flag or the next round.
Any prior model reservation remains fenced even if the in-memory flag is false.
Pending input, hosted/discovery/registered tool authority, Conversation state,
workspace effects, explicit compaction policies, previous output/usage, and
terminal/cancelled states remain outside this bounded adapter. Native context
uses only the separate bounded projection described below.

An admitted run must have its original active parent resource hold; it is
reused without acquiring another concurrency slot. A queued run with no hold
can be admitted under the same original run ID. Its run request hash reproduces
`store_auxiliary.rs::run_hash` and the original ModelConfig serialization order;
a pre-existing hold retains its recorded hash byte-for-byte. The original
response route, raw/effective request instructions, model round base, event
sequence high-water mark, portable context and journal remain authoritative.
`source_messages` starts empty because accepted user input is already recorded.
The durable adoption snapshot precedes Session's ordinary provider dispatch
fence; a cold stop between adoption and dispatch can resume that same response.

The real Session fixtures in `legacy-compaction.test.mjs` now also cover both
admitted and queued never-dispatched states with original Rust byte-array chunks
and separate journal entries. Each completes through public response retrieval,
settles one exact original completion event, keeps one parent run, preserves the
accepted user once, and survives a second whole-workerd restart without another
provider call. The negative fixture supplies an existing model reservation but
no volatile dispatch fence and asserts zero provider calls.

### Prepared legacy Conversation terminal cleanup

`legacy-conversation.ts` handles the original Conversation publication boundary
separately from native model execution. In the archived `finish_inner`,
`prepare_conversation_commit` runs before `ended_at_ms` and resource settlement.
A persisted binding with `prepared: true` therefore records a completed original
append or no-append decision. It does not authorize regenerating a model result,
reconstructing a Conversation snapshot, or appending the same items again.

A bounded retained text/reasoning terminal can now be adopted with that prepared
binding. Before the Session clears its original run, recovery stores an independent
release receipt. Only after canonical run clearing does it release the same
Conversation writer. The original `conv-response:<response_id>` account cleanup
reservation is reused with its original amount and exact owner/idempotency/hash
contract; a deployment's changed default cannot require fresh credit. Successful
release is persisted before financial completion so a lost accounting response
retries settlement rather than repeating the actor call. Unknown attempts keep
their existing observations and hold. Already-settled cleanup funding has the
same no-redispatch meaning as the archived release helper.

Original residual `conversation_releases` are also reconciled by the Session
alarm. The old capacity generation is passed when retained, so another generation
cannot be released. Missing publication proof is not interpreted as an already
completed append: the separate pre-publication adapter below owns that decision.
Pending paid effects and unrelated hosted/tool authority remain retained.

`tests/worker-typescript/legacy-conversation.test.mjs` seeds the original durable
JSON/chunk representation and runs the actual native Session, D1, Conversation
actor and public routes. It covers a committed append, a failed no-append,
unprepared publication, generation mismatch, an injected release 503, alarm
recovery and a second cold runtime. Public terminal objects remain unchanged,
committed content appears once, the original cleanup identities remain, and no
provider request is issued. This is a durable-format fixture, not a claim that
an original Rust process was killed at that boundary. The neighboring original
terminal and known-completion fixtures pass in the same focused run.

### Legacy terminal attachment pins

A retained original text/reasoning terminal can also carry ordinary accepted
file attachments. Attachment liveness is a separate effect from Conversation
publication and accounting: `space_pins.rs::release_response_files` is an
idempotent control-plane DELETE scoped to owner, Session and Response. It creates
no separate storage/model reservation and does not delete the underlying file.

`legacy-attachments.ts` persists a bounded per-Response cleanup key before the
native terminal is saved. Reconciliation requires both the native durable
terminal and canonical clearing of the original run, then releases only that
three-part pin identity. The release receipt remains on a failed D1 operation;
a cold alarm retries the same DELETE without downloading, importing, generating,
or publishing anything. This queue is intentionally independent of Conversation
cleanup because pin release has no cleanup funding lifecycle or actor lease.

The ordinary attachment release helper now requires Session identity as well as
owner and Response. The Session's scheduled reconciliation path additionally
checks its active legacy/native run before treating even a publicly retained
terminal as disposable; a completed public projection is not proof that its
canonical run has cleared. Failed response reads still propagate, and an owner
mismatch cannot authorize cleanup.

The actual Workerd fixture `legacy-attachments.test.mjs` uses original-format
Session chunks, live D1 pin/interlock triggers, and R2 files. It verifies durable
terminal/run ordering inside the intercepted pin DELETE, an injected DELETE
failure, cold-alarm recovery, and retained pins for an active legacy terminal
whose hosted authority is still unresolved. Public file deletion returns
`409 file_in_use` and preserves that source object; after canonical pin cleanup,
the same public deletion workflow succeeds and removes only its source object.
Pin cleanup allocates no new reservation and emits no provider request. This
is a durable-format migration fixture rather than an original-process kill.

### Never-dispatched native Responses

`legacy-native-undispatched.ts` extends the no-effect adapter to ordinary
`dynamic_v2` Responses under the same pinned provider binding. Before reading
private history, `legacy-undispatched.ts` checks every original completion
reservation key: no volatile flag can erase a previously admitted model effect.
Queued requests without a parent hold admit the original run identity; an
already-admitted request reuses its original reservation and request hash.

The adapter reconstructs `session_native.rs::native_generation_input` as a
working projection, without mutating the archived native journal. The selected
window remains ordered; referenced private entries are read through the chunk
codec, configuration/runtime positions are rebased with the platform-prefix
shift, and an unconsumed `NativeInputBatch` retains its exact raw item shape.
Portable messages before and after that batch use the original native text-part
encoding. A single pending current configuration is then applied by the shared
dynamic planner. No prior configuration frame is manufactured when neither its
stored metadata nor the original pending configuration proves it existed.

The bounded adapter covers initial unconsumed batches and materialized native
history before the first provider submission. Multiple pending configuration
revisions, uncertain partially-consumed batch boundaries, hosted/client or
Conversation authority remain outside this adapter. This is not a source replay.
`legacy-native-undispatched.test.mjs` seeds original byte-array chunks and tests
actual public Session activation for queued, admitted and already-materialized
states. Each emits the exact expected raw provider input and original completion
charge once, preserves the accepted source journal, and survives a second cold
restart without another action. Wrong provider binding and an existing model
reservation issue neither a token count nor a generation.

### Legacy Conversation terminal before publication

A retained original terminal can precede `ConversationBinding.prepared`. Recovery
now completes that bounded publication transaction before adopting the terminal.
The Session first applies the same no-pending-effect terminal authority checks;
`prepareLegacyConversationTerminal` additionally requires original message/reasoning
output, an owner/Session/Response route, the same accepted revision and capacity
generation, and the original active run funding for a successful append. It sends
only the original new `input_items` and `output`, original pin hash and native
provider provenance, with `defer_release: true`. It never uses an admission
snapshot as new input or issues another provider/tool operation.

The existing Conversation actor owns the immutable append receipt. A commit
whose acknowledgment was lost can be repeated under its original Response ID;
the actor returns the original revision without appending again. Only then does
the Session persist `prepared: true`, canonically publish/clear its terminal and
run, and execute the independent writer cleanup described above. A known failed
terminal or confirmed cancellation instead uses the original no-append path and
cleanup funding. Definite 4xx publication rejection (except 408/425/429 and a
capacity-pending response) follows the archived no-append/error decision:
`conversation_publication_rejected` overrides the earlier known model result's
terminal status, while the paid raw result remains retained. Transient/unknown
publication and generation mismatch keep the original run and capacity authority
for alarm recovery.

`legacy-conversation-publication.test.mjs` runs original-format Session and
Conversation chunks with actual Workerd actors, all D1 migrations and real
capacity escrow. Its synthetic Go entitlement accommodates five independently
reserved output envelopes rather than changing admission limits. The journey
covers fresh append, no-append, generation mismatch, definite publication
rejection, and an actor commit followed by a lost acknowledgment. After cold
recovery, original content appears once, original revision/generation and cleanup
identities remain, provider request count is zero, and no new model ledger entry
exists. As with the neighboring terminal fixtures, this exercises the exact old
serialized protocol rather than claiming an original-process interruption.

### Closed legacy registered Time dispatch

The archived `tool_dispatches` set is a response-wide budget counter, not an
effect receipt (`session_tool_budget.rs`). It remains populated after a built-in
Time call has returned and the final model turn has consumed that result. Treating
every nonempty budget counter as an unknown external effect stranded a valid
completed Response with an explicit `max_tool_calls` allowance.

`legacy-time-terminal.ts` classifies only this closed non-workspace, non-native
Time case. It requires the retained completed terminal, durable end time and
sealed ordinary branch boundary. Within the original run's immutable journal
range, every accepted model round is counted, each `time({})` call has exactly
one returned UTC/millisecond result, every call group closes before the next
assistant turn, and the original budget keys exactly equal those completed
execution identities. Pending completion/compaction, an unresolved group, another
tool, hosted authority, native history, and a live program do not gain execution
or publication authority from this classifier. Original budget keys, Time text
and model receipts are not rewritten.

Terminal projection then reuses the ordinary legacy branch exporter, including
its original pin hash check and historical instruction handling. A successor
therefore consumes the original Time JSON once rather than rerunning the clock
or duplicating a caller result.

`legacy-time-terminal.test.mjs` executes the exact archived WASM and pauses its
actual Session storage publication after the terminal/end cutoff. Two original
provider rounds charge exactly 10 microUSD each; the persisted Time budget key
and result are captured from that live run. A separate original Session stops
after budget admission but before producing a Time result. After swapping to
an isolated current native bundle on the same D1/DO/R2 state, the closed response
retains exact GET/SSE output and clears its run; the unknown dispatch remains
active without another provider request. One explicitly requested successor
receives the original Time payload and original system prefix, creates one model
receipt, and remains idempotent after a second cold runtime. Both original model
receipt identities and amounts remain unchanged. The synthetic Go entitlement
allows the two deliberately live cutoff Sessions without weakening service
concurrency limits. The fixture never overwrites the shared default Worker
bundle used by a release gate.
