# Rewrite compatibility review

## Ordinary Session journal paging

The archived Rust `session_views.rs::page` applies a 256 KiB serialized-entry
budget as well as the requested entry count. Both forward and backward pages
include at least one entry, even if that entry alone exceeds the budget. This is
part of the ordinary Dashboard journal workflow (`session-data.ts` requests 50
entries), not only an internal storage bound.

A real workerd comparison seeded the same legacy chunked Session and journal with
30 valid user messages, each containing 40,000 ASCII payload bytes. It then used
the exact archived Worker WASM and the native TypeScript Worker against the same
Durable Object identity and storage:

| Runtime before correction | HTTP status | Entries | Start/end | Response bytes |
| --- | --- | --- | --- | --- |
| Rust reference | 200 | 6 | 24 / 30 | 240,568 |
| TypeScript | 200 | 30 | 0 / 30 | 1,202,107 |

The native `Session.journalPage` selected only by count and therefore changed the
pagination boundary, increased response size, and returned different cursor/older
semantics for an unchanged request. The remedy is to restore directional
serialized-entry budgeting without imposing a rejection limit on a large single
message. The original journal response has no ETag; it should not acquire one
merely to repair a separate view validator regression.

Local reproducer: `.temp/compat-audit/journal-pages.mjs`; measured result:
`.temp/compat-audit/journal-report.json`. These are local disposable evidence;
the reproducible setup and pre-correction measurements are retained above.

## Management workspace operation identity

`docs/api.md` and archived `session_responses.rs::workspace_action` require the
caller to supply a stable `operation_id` for commit and restore, return that same
identity, and require an idle open workspace-enabled Session. The CLI
`Program.Workspace` and Dashboard `SessionWorkspace` already persist and send this
field. `WorkspaceRuntime.commitLocked` and `restoreVersionLocked` have durable
same-identity lookup and conflict handling.

The pre-correction TypeScript Session route discarded the field and passed a new
random `id('commit')` or `id('restore')` to those helpers for every HTTP request.
Consequently the adapter's durable idempotency was bypassed: a lost-response retry
could create another version, repeat safety checkpointing or repeat a restore.
The route also omitted the management identity from the response, accepted a
missing identity, and checked only `status === 'running'`, allowing a closed
Session to mutate its workspace. Restore the route-level original request and
lifecycle contract, pass its identity unchanged to the existing helper, and keep
registered Agent tool dispatch identities separate.

## Cross-binary Native AOT credential acceptance

A second review pass examined CLI persistence rather than the Worker phases
being changed in parallel. No additional substantive ordinary-path defect was
found in the checked scope.

The Linux acceptance ran the published Rust v0.3.0 executable and the checked
C# Linux x64 Native AOT executable against one isolated real Secret Service and
a synthetic TLS OIDC issuer. The sequence was:

1. Native AOT login completed discovery, PKCE callback, RS256/nonce/access-token
   hash validation and wrote its native protected credential.
2. The original Rust executable's `auth status` read that same credential and
   reported the deliberately short-lived access token as expired.
3. Native AOT `models` rotated the refresh token and made an authenticated API
   call; the fixture observed exactly one refresh and the new bearer token.
4. Original Rust `auth status` read the rotated credential as logged in, and
   Rust `auth logout` removed it.
5. Native AOT `auth status` then reported no stored login.

This confirms the real service/username identity, JSON credential wire format,
rotation and deletion interoperate across the two executables. It is not a
Windows or macOS credential receipt, and it does not claim a real production
Identity login. Both binaries used the same Linux `flock` rotation path and
isolated XDG application-data directory. The fixture used Debian system Python
with cryptography, D-Bus, libsecret and gnome-keyring. Native executable SHA-256
was `669feebe3d3ba410f4e3513f30645d3663a8354b1549cc1592aa4965f0a0c7e0`.

The local fully annotated runner is `.temp/compat-audit/cross_login.py`; its
receipt is `.temp/compat-audit/cross-login.log`. It adapts the existing
`apps/magents/tests/oauth_journey.py` in memory, without changing that fixture or
production code, and substitutes only the old executable for the intermediate
status/logout calls. The review also compared origin canonicalization, native
credential targets, lock paths, predecessor retirement before refresh, public
Responses JSON/stream terminal exits, and portable configuration parse/export
callers. No claim of exhaustive equivalence follows from this bounded review.

## Management route admission and nullable Append fields

A same-storage original-Rust/native workerd comparison demonstrated ordinary
management admission differences, including an effectful mistyped stream flag.
The original `Append` wire type deserializes `stream` as a boolean and nullable
`content` as `Option<String>`. Empty `tool_calls` and null `tool_call_id` are
ordinary empty `Message` fields, not unknown metadata.

| Request before correction | Rust | TypeScript |
| --- | --- | --- |
| `PUT /agents/missing` with `[]` | 400, invalid object | 404 before body validation |
| `PATCH /agents/missing` with an unknown field | 400, unknown field | 404 before body validation |
| Unsupported method on missing Agent's `/sessions` | 405 | 404 |
| `GET /usage/extra` or `/sessions/:id/view/extra` | 404 | 200 |
| Append `{content:null,messages:[user]}` | 200, one provider action | 400 |
| User message with `tool_calls:[]`, `tool_call_id:null` | 200, one provider action | 400 |
| Append with `stream:"false"` | 400, no provider action | 200 SSE, one provider action |

An additional valid content-only Append with explicitly empty `messages` and
`stream:false` was accepted by Rust while idle: it returned
`{queued:true,input_revision}` and durably scheduled a run. Native initially
returned `409 session_not_running`, so matching only active steering would not
preserve this ordinary admission path.

`tests/worker-typescript/management-parity.test.mjs` retains native assertions
without requiring an archived artifact and optionally runs the exact Rust oracle
on the same D1/R2/Durable Object state. It builds its own isolated native module,
not the default deployment bundle. Error status, code, message, content type,
provider-dispatch counts and steering acceptance fields are checked; a successful
queued run is drained before the next negative case so its asynchronous effect is
not attributed to that case. The pre-correction report is retained locally at
`.temp/compat-audit/management-report.json`.

The corrected management test now passes 12 fixed request cases against both
runtimes. Three extra Chat checks cover a string `stream`, a caller generation
parameter, and an explicitly missing `X-Agents-Session`; all reject before any
model dispatch or new Session. The original error status, code and message match
exactly. Validation cases cannot become SSE merely because a mistyped string is
truthy.

The same executable test holds actual provider I/O pending before accepting
ordinary active Session steering and Conversation-backed steering. Both Rust and
TypeScript then make exactly two model calls and settle exactly two corresponding
D1 model receipts. The next prepared provider messages contain the accepted
steering once, and the source journal contains it once both before completion and
after cold activation. Conversation terminal commit includes the accepted user
item once and leaves no reserved response capacity. Cold observation replays the
same retained items without a new provider call. The native assertions are always
run; an archived artifact adds the reference run rather than enabling the test.
This covers the held-provider acceptance window, not a separate terminal billing
reconciliation window.

The strengthened same-storage oracle receipt is
`.temp/compat-audit/management-held-final.log` (26.3 seconds on the rewrite host).
