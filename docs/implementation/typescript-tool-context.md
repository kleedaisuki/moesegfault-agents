# Native tool authority and append-only context

## One provider/count representation

`apps/worker/src/tools/registered-context.ts` is a pure planner shared by native
Responses generation and standalone exact counting through
`provider.preparedProviderRequest`. It retains explicit storage-owned update
positions; it does not recognize authority by parsing a user's text markers.
The ordered representation matches the archived implementation:

1. Fixed platform system message (`DYNAMIC_PREFIX`).
2. Previously submitted native history, including earlier trusted transitions.
3. Newly accepted input or tool results.
4. Changed Agent guidance, first-use skill references, and changed tool catalog.
5. Changed response/runtime guidance.

The authoritative references are archived `session_native.rs`:
`native_generation_input` appends the accepted batch before pending
configuration revisions, and `append_native_context_update` appends runtime
updates afterward. `auxiliary_context.rs` uses the same ordering. Both routes
therefore use one native planner rather than independent renderers that can
produce different exact counts.

The immutable pin remains provenance. Agent edits are separate configuration
revisions; instruction-only edits do not change a catalog's SHA-256. Actual
registered schemas live in an ordinary user-role catalog message. The callable
provider declaration is the fixed `__agents_call_tool` envelope, including an
empty current catalog. Current tool/capability/schema validation is repeated at
the effect boundary; old catalogs and provider-supplied caller metadata grant
no authority.

After a provider input is prepared, the Session persists its exact native items,
owned position histories and catalog revision before dispatch. Its next append
boundary advances to the entire submitted input, not the original user-input
position. Otherwise a later edit can insert before an already-submitted prefix
or accidentally omit a previously inserted update.

## Discovery is retained authority, not an alias lookup

`tools/discovery.ts` stores a response-scoped callable registry. Namespace and
custom aliases use the original length-prefixed SHA-256 encoding. Initial
provider declarations remain unchanged when deferred schemas become loaded:
search publishes canonical `tool_search_call` / `tool_search_output` items,
while the matching private function result carries the loaded schemas and
invocation bridge back to the provider.

A successor inherits a deferred tool only when its exact declaration remains
valid and the current retained native context contains the matching owned output
witness. Removing a witness, replacing a declaration, or supplying an unrequested
client search output does not mint authority. Newly supplied client tools cannot
shadow a pinned harness name or introduce credential-bearing hosted bindings.
Only loaded, permitted declarations enter programmatic grants. MCP capabilities
remain owner-bound adapters and never become caller-local functions.

The provider's private native call is retained for replay. Canonical output and
the source journal use the logical namespace/name and exact arguments. Complete
strict arguments are validated before publishing a handoff; malformed or partial
private registered envelopes do not become callable public items. Known paid
model usage remains a financial fact even when logical projection fails.

## Verified stale assertion correction

The old auxiliary journey asserted that a previous response instruction's text
must disappear entirely from a later count input. Running the **actual archived
Rust Worker** with

```
MAGENTS_WORKER_CASE='Responses auxiliary compact and count' node --test tests/worker/http.test.mjs
```

reproduced the same failure at `auxiliary-journey.mjs:75`. Current dynamic V2
retains that historical frame and appends an explicit ended/replace transition.
Deleting its text would rewrite the accepted append-only representation and
invalidate existing prompt-cache behavior. The corrected oracle checks the
latest effective system-scoped transition rather than literal absence of all
historical text. Diagnostic output from the reference execution was retained in
`.temp/original-rust-auxiliary-reference.log`; the semantic source evidence above
is independent of that disposable log.

## Native verification

- `tests/worker-typescript/discovery.test.mjs`: stable declarations, exact loaded
  witnesses, strict inner arguments, conflict/replay, reserved-name boundaries,
  caller forgery, and client-search authority in real workerd.
- `tests/worker-typescript/registered-context.test.mjs`: legacy call/result
  preservation, immutable provider prefix, digest-stable instruction edits,
  fixed dispatcher declarations, stale/revoked/schema corrections and partial
  private-call filtering.
- `tests/worker-typescript/discovery-session.test.mjs`: the original five
  end-to-end discovery journeys against the native bundled Worker, real D1
  migrations and Durable Objects. No alternate route mock is used.
