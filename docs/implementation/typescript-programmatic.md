# Native programmatic tool execution

The TypeScript executor is `apps/worker/src/tools/programmatic.ts`. It uses the
existing Worker Loader JavaScript protocol, not a Rust/WASM adapter or another
agent harness. `programmatic-template.ts` retains the original trusted module
as a string asset; source is substituted only as a JSON string literal. The
parent Worker never evaluates user source.

## Ownership and invariants

- A Program belongs to one owner, Session, source Response and provider call.
  The public `program` identity and nested `caller` relation are independent of
  the private `__agents_program` provider alias.
- The immutable exact module and its SHA-256 are retained once separately from
  the changing call journal. Deployment cannot change code behind a retained
  worker cache identity; ordinary nested journal writes do not rewrite the
  trusted runtime module.
- `programmaticDefinitions` derives grants from explicit programmatic callers,
  pinned time, and the owner-bound MCP discovery snapshot. It validates Loader
  availability, exact tariffs and shared client schemas before inference.
- The parent validates each entire proposed batch before granting an effect.
  Nested dispatch is write-ahead journaled, results become durable before they
  reach JavaScript, and resolution order follows actual completion order. A
  callback cannot authorize Bash or obtain a private MCP endpoint by supplying
  its own caller ID.
- One native full-duplex NDJSON request holds the real asynchronous stack across
  awaits. The child has `globalOutbound: null`, no bindings, explicit Node-disable
  flags, no tails, and one 100-ms enforced CPU slot. Missing live stack after
  dispatch is an incomplete result, never permission to rerun source.
- Creation-day, request and CPU capacity use the ordinary exact financial ledger
  and pinned tariff revision. Native request evidence precedes charges; a known
  result is retained before settlement. An unproven outcome retains its hold.

## Warm caller-owned continuation

`tools/programmatic-mailbox.ts` isolates the durable acceptance contract from
Session transport. `pauseBatch` retains all causal calls for an epoch;
`prepare` validates exact call IDs, caller, result type and output schema without
changing state. `commit` atomically fixes the successor Response and input digest;
`activate` is separate so Session admission and conversation capacity can become
durable before the original source sees results.

The original execution polls its mailbox using its own timer/I/O context.
Incoming callback requests never resolve a Promise created by another request.
Partial parallel results carry unresolved calls into the next immutable epoch;
same-key acceptance is observable without application twice, and a conflicting
successor or value is rejected. The Session owns public handoff completion,
per-Response usage baselines, observer closure and the one still-funded Run.

## Evidence

Run `node --test tests/worker-typescript/programmatic.test.mjs`. It bundles the
native module and runs the actual workerd Loader with all D1 migrations. It
covers two sequential time awaits in one source request, exact fee amounts,
call replay, strict argument denial, actual parallel `Promise.race` resolution,
and two caller-owned function/custom callback requests with a preserved native
`Math.random()` value. Forged callers and invalid output schemas are rejected
before mailbox activation. Isolated environment probes verify no Node, secret,
console or crypto bindings.

`tests/worker-typescript/programmatic-session.test.mjs` reuses the original
Session journey assertions against the bundled TypeScript Worker, real Durable
Objects, D1 and Loader. The time, MCP, admission, caller-owned continuation,
approval and Conversation journeys pass, including strict OpenAI SDK/Pydantic
wire validation. Approval resumption uses fresh successor credentials while
retaining the original effect identity; rejection emits the established MCP
protocol error without performing the effect. Conversation history and parent
Responses remain immutable while the original program stack continues.

The native-only `cancellation` case also cancels a completed caller handoff
while its original program is waiting. Its published SSE, cancel result and
later GET remain identical; the original run reservation settles with
`execution_finished_at`, releasing concurrency, and all three native fees occur
exactly once. No successor inference or remote effect is dispatched.

The trusted runtime comes from the existing implementation contract documented
in [programmatic tools](../full-responses-programmatic-tools.md). Cloudflare's
[Loader API](https://developers.cloudflare.com/dynamic-workers/api-reference/)
and [limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/)
explain why a cached worker identity is not a persistent arbitrary JavaScript
heap and why source-request continuation must use actual duplex input I/O.

## Legacy cold caller handoff cancellation

`legacy-programmatic.ts` preserves the old completed caller-handoff contract
without pretending to reconstruct a Dynamic Worker heap. A cancellation of an
old retained background handoff sets `cancel_requested` on the authoritative
legacy Run response. The public completed parent and its terminal event remain
unchanged. A later attempt to continue that cancelled source fails with the
original `program_not_active` code before importing a child or dispatching work.
Foreground and non-retained old parents retain their established cancel errors.

The original Rust cold alarm treats a persisted completed ProgramPause as
waiting for input even when no source stack survives. It does not produce a
new native request/CPU receipt merely from the pause or cancellation flag. The
adapter therefore retains original ProgramState, admission, runtime receipt and
unresolved financial hold; it does not substitute an invented successful source
abort or free ambiguous capacity. Warm native cancellation remains the separate
proven full-duplex path described above. An original active non-paused program
requires its precise dispatch/settlement recovery, not this pause adapter.

`tests/worker-typescript/legacy-programmatic.test.mjs` seeds the original
chunked Session/Response/ProgramState envelope, calls the actual public cancel
and continuation routes, and cold-restarts workerd. It verifies unchanged public
GET/terminal cursors and private runtime receipts, durable cancellation, zero
new model/effect dispatches, and the unchanged original unresolved reservation.
This is a stored-format fixture derived from the archived Rust contract, not a
claim that the original live JavaScript stack was migrated.

## Archived caller successor after loss of the source stack

A completed original caller handoff is not itself a failed Response. The
archived Rust implementation can accept valid caller results after its isolate
has gone: its durable ProgramState accepts those results, changes the Program
phase to `incomplete/program_runtime_expired`, and publishes the original
`program_output`. It then supplies one internal result to the original
`__agents_program` model call and continues the already funded model loop. The
successor Response may therefore complete successfully while containing an
incomplete Program output. Returning a new HTTP 409 or ending the successor at
the incomplete Program would not preserve this behavior.

`legacy-programmatic-successor.ts` implements this path for a same-Agent,
same-provider `dynamic_v2` caller handoff without workspace, MCP, Conversation,
registered-tool or deferred-discovery authority. It verifies the original
Program operation identity, code digest, owner scope, retained client grants,
call identities and output schemas. Acceptance writes the original updated
ProgramState and a successor receipt in one transaction before any new model
admission. Cold recovery resumes that receipt rather than opening a Loader or
executing the Program source. The original completed parent and native request
receipt remain immutable.

The successor reuses the original run reservation and model-round base. Its
native input retains the private provider call and original trusted context
positions, then appends the exact original array-shaped internal tool result.
The next model ledger event is `response:<successor>:round:0`; no new concurrency
slot or Dynamic Worker creation/request/CPU allocation is inferred. Known public
completion is independent of unresolved original resource observations. Those
keep their original hold and a per-run accounting retry marker; later real
observations settle that same reservation without changing the public result.
A background successor does not restart the old foreground worker clock: its
`worker.wall` observation retains the last known pre-pause worker duration.

`legacy-programmatic-successor.test.mjs` creates a caller handoff through the
actual archived Rust WASM, disposes workerd, and continues on either Rust (the
cold oracle) or TypeScript. Both issue exactly two model calls overall, retain
one original run and two exact model charges, keep the old parent unchanged,
and publish the same incomplete Program result before the final model answer.
The next provider `input` matches the cold Rust oracle after normalizing only
the separately generated public Program identity. The native fixture additionally
checks invalid callers/results, empty initial event outputs, exact journal
append boundaries, same-key replay, a second cold reload, durable expired
Program state, and accounting-only completion after a late observation. With
`LEGACY_PROGRAM_ACCEPTANCE_CRASH=1`, it interrupts execution immediately after
the acceptance transaction commits, cold-restarts workerd, and proves the same
accepted successor issues only its one remaining model request.
`LEGACY_PROGRAM_BACKGROUND=1` checks the background successor and its frozen
foreground wall quantity. It does not reconstruct the old JavaScript heap.
