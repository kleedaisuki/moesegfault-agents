# Responses control compatibility in TypeScript

`apps/worker/src/controls.ts` separates public syntax, provider capabilities and
trusted harness effects. The reference is the existing Rust
`responses_wire.rs`, `responses_controls.rs`, `provider_controls.rs`, and legacy
`GenerationOptions` adapters, not an assumed universal OpenAI contract.

## Public syntax

The public field allowlist matches `ResponseRequest`; unknown fields remain an
explicit error. Validation covers sampling, metadata, include projections,
reasoning, cache options, context-management operations, prompt references,
moderation/access policy, text formats and streaming options. Tool declarations,
choice resolution, input families, schema compilation and output validation stay
with the shared client-tool module rather than a second competing schema engine.

`normalizeResponseControls` preserves Rust's nullable defaults: null/absent stream
and background are false, null/absent store is true, and null tools/include become
empty arrays. Metadata null remains invalid. Integer controls retain their typed
Rust boundary: a lexical JSON `1.0` is not silently accepted as a `u32` merely
because JavaScript's `Number.isInteger(1)` is true. Numeric source metadata is
preserved through normalization.

## Capability and effect boundary

| Path | Preserved behavior |
| --- | --- |
| DeepSeek native Responses | Refuse explicit cache controls, unsupported tiers/vendor extensions, reasoning summaries, and unsupported sampling combinations before paid model admission. |
| DeepSeek native verbosity | Append the established response-scoped instruction to the actual counted input; leave the pinned prefix and original public request unchanged. |
| DeepSeek native ignored defaults | Strip the same fields the old adapter stripped after their defaults or harness effects are established. |
| OpenRouter native Responses | Preserve the existing explicit refusal of moderation, access programs, cache retention and personality extensions. |
| Generic native BYOK | Retain vendor controls rather than applying another provider's restrictions. |
| Legacy Chat/Anthropic | Keep the actual `GenerationOptions` capability checks and mappings. Do not turn unused native-only capability helpers into new rejection paths. |

The old `requires_native_provider()` helper was not called by the legacy route.
Some vendor-only fields and `text.verbosity` were therefore accepted but not sent
by legacy adapters. That behavior remains accepted/ignored in this language
rewrite. Forwarding such fields now could change generation, context and costs;
rejecting them now would break established callers. This is a compatibility
boundary, not a claim that those controls took effect.

`HarnessControlEffects` is constructed by trusted Session preparation. User JSON
cannot assert that a tool counter, single-call policy or automatic window fitter
exists. DeepSeek control stripping relies on those real effects, not mere field
acceptance. The exact same prepared body is then measured, reserved and sent.

## Observed legacy request mappings

Anthropic preserves function `strict`, JSON-schema output through
`output_config.format`, actual tool selection and single-tool controls, and the
first system block's ephemeral cache breakpoint. No tool choice is emitted when
there are no tools; choice `none` does not acquire a parallel-use flag.

DeepSeek effort conversion uses the resolved origin, including a user-owned
credential routed to DeepSeek: minimal becomes low; medium/xhigh become high.
Chat sets `thinking`/`reasoning_effort`; Anthropic sets `thinking` and enabled
`output_config.effort`. OpenRouter retains its own `reasoning.effort` shape.

## Explicit truncation

`context.truncateContext` counts the actual native prepared body, selects complete
historical user-turn groups, and retains a verified fitting candidate during
binary search. It never separates a call from its result, including client tool
search and MCP approval pairs. Historical system/developer messages and explicit
trusted required positions survive; obsolete positions can be omitted. The
active suffix boundary is supplied by Session, and the helper cannot cut beyond
it. Original history remains unchanged: Session persists the selected window
and measured body before inference.

A missing exact renderer is not a fabricated fit. Unknown-model admission keeps
its available-window funding upper bound; a real exact overflow remains an error
when the active request cannot fit without truncating protected content.

## Verification

`tests/worker-typescript/controls.test.mjs` bundles the production helpers and the
real `preparedProviderRequest` into workerd. It verifies public defaults and
errors, lexical integer distinctions, provider-specific refusal/acceptance,
trusted effects, real counted verbosity input, all legacy mappings above, header
families, and preservation of the original request. No model is called.

`tests/worker-typescript/tokenizer.test.mjs` additionally executes the actual
window fitter and verifies unchanged immutable source, retained developer
instructions and the active user suffix, complete tool-group removal, and exact
post-fit measurement. The shared tokenizer/recipe/chunk reference cases are
recorded in `typescript-tokenizer.md`.

## Exact JSON Schema numeric validation

Client schemas and provider outputs retain their original numeric lexemes through
`parseJson` and `cloneJson`; `structuredClone` would silently discard that state.
`schema-numbers.ts` represents each number as a signed BigInt coefficient and a
base-ten exponent. The vendored validator uses exact comparisons for integer
membership, minimum/maximum (including exclusive bounds), divisibility, and
recursive equality for const/enum/uniqueItems. Numerically equal spellings such
as `10`, `10.0`, and `1e1` remain equal in schema validation, while persistence
hashes continue preserving lexical distinctions. Root scalar structured outputs
supply their original wire text because a JavaScript primitive cannot carry a
WeakMap entry. No process-global last-number cache is used.

The numeric limits are copied from
`legacy/crates/agents-worker/src/responses_schema.rs`: 4096 expanded digits per
number, 64 Ki expanded digits per schema or instance, and 256 Ki across all
request schemas. Work accounting includes instance bytes plus expanded numeric
digits. These established product limits bound exact arithmetic without
rejecting legal bounded values merely because they exceed binary64 or the safe
integer range. For example, `1e4000` is accepted where the schema allows it.
This follows the [JSON Schema numeric model](https://json-schema.org/draft/2020-12/json-schema-validation#section-4.2),
which does not impose the host language's precision limits.

Reproduction:

```sh
node --test tests/worker-typescript/schema-numbers.test.mjs
python3 scripts/verify-schema-numbers.py
```

The first command exercises the native client/structured-output path in real
workerd. The second builds a temporary oracle by including the archived policy
source unchanged, with jsonschema 0.49.9 arbitrary-precision and serde_json
1.0.154, then runs the same corpus against both implementations. It covers
adjacent integers above 2^64, exact decimal multiples, nested const/enum and
uniqueness, escaped/Unicode property pointers, draft-4 exclusive bounds, scalar
provider outputs, and per-number, aggregate, request-wide and product-work
budgets. The oracle is development-only; the native product has no Rust fallback.

## Public Response projection

`response-view.ts` mirrors the archived Rust public response object rather than
the defaults of a particular SDK. Unspecified sampling and reasoning fields are
null, optional request controls retain their null/echo shape, and an upstream
effective service tier is distinct from the requested service tier. Known usage
details produce standard `usage`; an unknown reasoning or cache-write count
produces only `agents_usage`, never a fabricated zero.

Tool projection removes MCP transport credentials and execution-only network
secrets without changing the stored request. Lifecycle response events own an
output snapshot: later streamed items cannot rewrite creation or initial
in-progress events through an aliased array. Ordinary delta frames do not copy
the accumulated output.

`response-view.test.mjs` seeds the same old-format Session and response records
into actual workerd storage, then reads them using the exact archived Rust WASM
and native Session. Default, complete/unknown/unreported usage, echoed controls,
tool descriptors, cancellation, failure and incomplete cases match as full
objects. The current Python SDK validates common response shapes separately:
the archived moderation-request echo and vendor network-tool extensions predate
its result models and remain governed by the original wire contract.

## Cancellation and deletion

The original API cancels only `background:true` responses, including an already
completed programmatic handoff. A foreground streaming request is still a
foreground request and receives `400 response_not_background`; the accepted
warm-programmatic cancellation fixture uses both `stream:true` and
`background:true` explicitly.

A background cancel is durable intent, not an immediate fabricated terminal.
It returns the current response with `agents_cancel_requested`, retains the
original live provider request and settles its known usage exactly once before
ending further work. Active hosted-code cancellation still signals its actual
execution. Cancelled replay ends with the original `error/response_cancelled`
event, not a new `response.cancelled` event family. If the provider receipt is
lost across cold activation, an already accepted cancel still publishes a
cancelled response while keeping the unknown completion reservation unresolved.

Deleting a head response with outstanding client calls returns the original
`409 client_tool_outputs_required`. A retained terminal response gets a durable
deleted record with its payload fields cleared before blob references are
released; legacy response payloads are cleared too. Terminal `store:false`
responses remain unretained, while an active private response may still be
cancelled. The source journal and private native-reference lifetimes remain
separate from deleting a Response's public body.

`response-mutations.test.mjs` compares real archived Rust and native workerd
responses for selected method/query/body/state combinations, foreground denial,
background terminal idempotence, private retention and pending-call deletion.
It also runs actual held provider submissions: background cancel waits for and
retains the single paid answer; foreground cancel leaves its stream completing
normally. A faithful durable cold-loss fixture compares accepted cancellation
without another provider request, model charge or release of its unknown hold.
