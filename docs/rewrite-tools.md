# Native tool runtime ownership and acceptance

The TypeScript Session is the serialized authority for tool dispatch, publication,
steering and cancellation. `tools.ts` renders the original stable registered-tool
order. Provider call IDs are transport identities, not globally unique execution
identities: durable operations use `tools/identity.ts` and include the immutable run and
model-round identities. The legacy framing is UTF-8 byte-length/run/round/
byte-length/call, not JavaScript string length. Public `call_id` remains unchanged.
An undefined round preserves old adapter identities; an approval successor resumes
the original stored operation rather than deriving a new key from its new run.

## Workspace state and lifecycle

`tools/gate.ts` is the shared per-actor authority for Code and Workspace effects.
Top-level mutation operations queue by the actual actor state object. Internal
steps inherit an opaque scope only while that scope remains the active owner;
a stale scope queues normally. This permits nested checkpoint/restore/release
steps without a recursive-lock deadlock and prevents independent callers from
joining an unrelated in-flight operation. Distinct actors remain independent.
Low-level daemon cancellation deliberately bypasses this gate, so cancellation
can interrupt the operation currently holding it. Immutable committed archive
reads do not queue behind live compute.

`tests/worker-typescript/code-workspace-gate.test.mjs` verifies the real shared
authority in one bundle, with production D1 migrations, R2 and an actual Jupyter
daemon. While Python owns the supervisor, concurrent Bash does not dispatch.
Bash executes successfully after Python completes, instead of turning a daemon
409 into an unknown outcome. CID deletion, resource finalization, checkpoint and
physical release complete with no pending observations. Set
`MAGENTS_GATE_DAEMON_IMAGE` to a built daemon image for this targeted journey.

`tools/workspace.ts` talks to the unchanged workspace daemon HTTP protocol through
`DurableObjectState.container.getTcpPort(8080)`. It preserves the original
`workspace:token`, `workspace:boot`, dispatch fences, manifests, restore intents,
release intents, generation counters and lease keys. Credentials stay in startup
and HTTP headers, not Bash environments.

An issued Bash operation is recovered by daemon execution ID. A changed boot or
missing retained result produces `tool_outcome_unknown`; it never resubmits a
command. Checkpoints use streaming compressed archives, checksum-verified R2 PUT,
owner-scoped immutable blobs and strong references. Generation reservation
precedes pointer publication. Saved-version restore commits its safety version
and durable target intent before replacement; every subsequent ready operation
finishes pending replacement before allowing Bash.

`tools/lease.ts` funds the independent 30-minute warm-container clock. Actual
interval observations precede settlement; a stopped incarnation without a known
release acknowledgement retains its unknown hold. Release saves the checkpoint
and intent before destroy, then records the actual destruction acknowledgement.
A post-settlement cleanup interruption replays the retained observation instead
of charging twice. Pending Python artifact publication prevents physical release.

`exportBranch` anchors an immutable source archive, while `importBranch` binds
it to the child and leaves a seed intent. First child boot publishes the child's
pointer and restores the archive. VM/Python process memory is not cloned. A
response anchor preserves historical branch content independently of the source's
moving checkpoint; transient transfer references expire in the maintenance job.

Legacy session-local checkpoint archives are promoted by a funded, checksum-verified
R2 copy into owner-shared immutable blobs without modifying the donor manifest.
The promotion retains its dispatch and known-receipt state; an ambiguous copy
recovers from the exact candidate object rather than executing user work again.

The read-only archive route downloads only the committed checkpoint. It neither
boots compute nor captures live mutations. Account Space workspace versions remain
immutable GET/list/content resources, with the original pagination, snapshot
headers and exact per-read R2 operation funding. Creation and restore stay on the
owning Session API, rather than inventing mutable version-resource endpoints.

## MCP

`tools/mcp.ts` implements native JSON-RPC over JSON and SSE, current stateless
`server/discover`, negotiated legacy initialization, immutable tool discovery,
allowed-callers/allowed-tools filtering, parameter-header projection and public
MCP items. MCP transport uses a 30-second header deadline and 90-second response
stall deadline; progress can extend a legitimately active call.

Headers use the original owner/Response/label/URL AES-GCM additional-data context.
Catalog and argument validation reuse the native shared JSON Schema validator.
Default approval remains an actual pause. An approval successor must provide
fresh credentials when the original server required them. Rebinding checks the
same origin and current caller grants; the exact approved schema is checked
before dispatch. Known results are stored before returning them; an interrupted
issued RPC is not replayed. Large snapshots/results use the shared chunked
persistence format, not a single oversized Durable Object value.

`prepareMcpReadOnly` performs fresh discovery for current count-request declarations
under an independent account-funded Worker wall-time scope. It requires a ready
catalog instead of returning a zero-schema count after a disconnected server.
It accesses no Session, file or approval state and clears returned credentials;
count metadata does not silently become executable grants. Omitted declarations
produce an empty catalog, rather than inheriting stale capabilities.

This follows the project's existing MCP implementation and the
[Streamable HTTP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports):
JSON and SSE responses, session propagation, and disconnects distinct from
cancellation are protocol behavior rather than provider-specific shortcuts.

## Hosted web search

`tools/search.ts` pins a secret-free service/options binding per Response. It
supports the dedicated DeepSeek search/fetch API and explicitly selected BYOK
Responses search without credential fallback. Dedicated search includes injected
site filters in the actual Unicode query budget. Fetch/find performs one fetch;
find is literal line matching. The exact known provider receipt is persisted
before independent API-fee settlement. Platform successful nonempty requests
charge the existing 750 microUSD unit; BYOK does not become platform API spend.
Canonical public actions use actual upstream evidence, not invented citations.

## Executable receipts

`tests/worker-typescript/tools-runtime.test.mjs` covers pinned object-tool
compatibility, current MCP discovery, encrypted headers, Unicode parameter
headers, JSON/SSE, retained-result replay, default approval, credential rotation
across an approval successor, unknown no-replay, UTF-8 execution-key framing and
reused provider call IDs in distinct model rounds.

`tests/worker-typescript/workspace.test.mjs` runs the native TypeScript runtime
against a real daemon process in Docker with all production D1 migrations and
Miniflare R2. Set `MAGENTS_DAEMON_IMAGE` to a built daemon image. An optional
`MAGENTS_DAEMON_BINARY` mounts an already-built daemon into a compatible Linux
base for fast local acceptance. The local Node bridge adapts Web Stream length
metadata and duplex initialization only; production does not buffer checkpoints.
Bash built-ins avoid host-wide UID process-count interference in a Docker bridge;
the daemon still performs actual UID-isolated Bash filesystem mutations.

The verified journey writes files, cancels a running Bash operation, executes two rounds with reused
provider item/call IDs and different arguments without confusing a retry, saves
and downloads an immutable version,
branches a new daemon with independent mutations, restores with a safety version,
replays one Bash ID without a duplicate append, serves the committed archive without capturing
live mutations, promotes an old session-local archive without modifying its donor,
interrupts post-settlement release
cleanup, destroys compute, cold-restores the compressed R2 checkpoint and rejects
old-boot command replay. All resource observations and holds finalize. Local
runs took 16.9–35.4 seconds for the expanded journey under varying local host load; this is not a Cloudflare
cold-placement latency measurement.

Known compatibility work must remain explicit: legacy in-flight hosted-operation migration, full
MCP schema-validation parity and deferred dynamic-tool discovery are not proved
by these receipts. Image, Python and programmatic adapters own their additional
artifact, supervision and metering journeys; a functioning transport alone does
not establish those lifecycle contracts.


## SSE observation entropy

`obfuscation.ts` ports the original private observation entropy independently of
canonical events and model context. New responses retain a 32-byte seed in the
existing `obfuscation_seed` field. Older responses atomically initialize the
existing `response-obfuscation:<id>` Durable Object key without changing their
request, execution phase or activity clock.

Delta projection uses Web Crypto HMAC-SHA-256 over the original domain separator,
big-endian 64-bit UTF-8 response-ID byte length, response-ID bytes and event
sequence. The digest selects 16–32 lowercase hexadecimal padding characters.
Existing legacy string padding remains unchanged. Disabling padding removes it
from that observer's clone only; non-delta events never carry padding. An
observer changing to a successor response replaces its entropy context, while
already queued frames retain the original response's context.

`tests/worker-typescript/obfuscation.test.mjs` executes the native module in actual
workerd and compares against an independent Node HMAC oracle. It covers Unicode
IDs, full-u64 sequence preservation, float/non-delta behavior, legacy padding,
concurrent SQLite lazy initialization, observer projection independence and
successor-context reset. The full Worker HTTP journey also verifies default padding, stable replay by
sequence, disabled GET projection and disabled creation projection, with no
additional provider dispatch when retrieval options change. Its retained
assertions are in `tests/worker-typescript/http.test.mjs`.

## Chat edge observation repair

`chat-relay.ts` wraps successful Chat SSE at the edge; it never creates or
cancels an inference run. Normal observation retains only UTF-8 byte length,
assistant-role state and a native `crypto.DigestStream` SHA-256 accumulator,
not cumulative generated text. The `X-Agents-Run` identity must be `run_` plus
32 hexadecimal digits, and every forwarded completion chunk is checked against
that run and the requested agent model. A received terminal is authoritative:
a missing `[DONE]` is repaired locally without a second subscription.

Premature EOF or transport loss opens the same internal
`GET /chat-runs/{run}?stream=true`. Its trusted `agents.json` envelope may carry
the exact terminal receipt, or a finite JSON receipt may be returned directly.
Repair checks the original UTF-8 prefix length, code-point boundary and SHA-256
before emitting only the missing suffix and original terminal. Failed-run
receipts preserve the original error object. Internal SSE protocol corruption,
prefix mismatch and overload fail explicitly rather than re-running the POST.
The reconnect budget is 32 GET attempts and 120 seconds of handshake, finite
receipt reads and backoff; a healthy attached subscription does not consume that
budget. A single in-flight subscription survives keepalive ticks. Request
abort cancels only the observer reader, timers and late-arriving response bodies.

Focused native workerd acceptance lives in
`tests/worker-typescript/chat-relay.test.mjs`: native digest operation, Unicode
prefix repair (including a suffix-leading U+FEFF), zero-lookup terminal repair,
finite and streaming receipts, transient retry, early DONE, mismatch, overload,
protocol rejection, original failed terminal, observer cancellation and both
budget limits. Run with `node --test tests/worker-typescript/chat-relay.test.mjs`.
The full original fault-injection Chat journey is independently exercised by the
Session/edge integration owner.
