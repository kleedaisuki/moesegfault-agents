# TypeScript Worker and Native AOT CLI compatibility

This is the migration inventory and validation record for replacing the Rust
Cloudflare application and `magents` without changing their user contracts.
The original implementation is `dfea8b1`; original source paths refer to that
tree, or the same path under `legacy/` after archival. The Linux workspace
supervisor is a separate container product.

## State and deployment identity

| Boundary | Compatibility requirement | Original source |
| --- | --- | --- |
| Durable Objects | Preserve `Session`, `Session4G`, `AuthSession`, `ConversationState`, `ModelOperation`, `FileIngest`, binding names, and exact `idFromName` inputs. Preserve deployed migration history `v1` through `v4-file-ingest-alarms`; a language change needs no namespace replacement. | `wrangler.jsonc`, actor routing callers |
| Session state | `session.v1` contains a chunk index `{generation,chunks,bytes?}`, not the session JSON. Chunks are numeric byte arrays at `${key}:${generation}:${n}`, at most 256 KiB each. Publish the new index last. Old indices without `bytes` remain readable. | `session_storage.rs` |
| Session journal | Read separate `journal:${n}` chunked JSON messages according to session `journal_count`; `journal:count` is the append checkpoint. Preserve `session.projection-ack`, durable run/dispatch fences, configuration/layout and native-context state. | `session.rs:2650`, `session_storage.rs` |
| Conversation authority | Owner binding and lease/activation/capacity state live in `conversation.v1`; do not replace it with a session-local message list. Item bodies and references have independently accounted lifetimes. | `conversation_state.rs`, `conversation_quota*.rs` |
| Account compaction | Preserve `compact.receipt.v1`, `compact.input.v1`, `compact.result.v1`, `compact.output.v1`, phase and generation fences. Recover a known result before classifying cold loss; never rerun an ambiguous provider effect. | `model_operation.rs`, `docs/execution-leases.md` |
| File ingestion | DO stores immutable `{owner,store,file,generation}` at `file-ingest.key.v1`; D1 owns phases, funding and leases. | `file_index_actor.rs` |
| R2 | Keep existing bucket bindings and object-key/reference/retention contracts. Current conversation archives and checkpoints are user state, not age-expiring diagnostics. | `docs/data-lifecycle.md`, `workspace*.rs`, `space*.rs` |
| D1 | Keep all forward-only migrations and triggers. Enforce account ownership, idempotency and unique event identities in existing tables rather than building a second ledger. | `migrations/`, `docs/billing.md` |

The original Worker uses DO alarms and a 15-minute scheduled recovery handler,
not Cloudflare Queues. Scheduled work includes auth expiry, Space recovery and
attachment pins, upload recovery, receipt diagnostics GC, checkpoint GC, file
index scheduling and storage reconciliation (`lib.rs`). Preserve all of these.
Alarm times are absolute Unix milliseconds in the native API; do not port the
old worker-rs offset confusion described in `tests/worker/README.md`.

**Financial arithmetic is an integer contract.** Use `bigint` for signed SQLite
64-bit money and rational tariffs, pass decimal strings through
`CAST(? AS INTEGER)`, and read large amounts through `CAST(... AS TEXT)`. Ordinary
JavaScript `number` loses accepted values above `2^53-1`; rounding each token or
resource component independently changes charges. See `docs/billing.md:167`.

## Credentials and browser/native authentication

Retain the existing environment's `DATA_ENCRYPTION_KEY`. Its base64url-no-padding
decoded bytes form the 32-byte AES-256-GCM key. Persisted encrypted values decode
to version byte `1`, 12-byte nonce, then ciphertext including the 16-byte tag.
The original UTF-8 owner/purpose string is authenticated additional data (AAD).
Browser token AAD is `session:${token_hash}`; provider-key AAD has legacy and new
credential namespaces (`provider_keys.rs:333`). Changing either the envelope or
AAD silently strands existing credentials. `hash_secret` is unpadded base64url
SHA-256, not hex. ES256 assertions use Web Crypto's raw P1363 `r||s` signature.

Keep Identity subject ownership, strict browser CSRF/origin behavior, serialized
AuthSession refresh rotation and physical expired-session deletion. Native OAuth
and management bearer credentials are not platform inference API keys. The
existing synthetic fixture covers these classes independently.

Local environment variables need not contain deployment credentials: the host
has stored Wrangler login configuration and `gh auth status` succeeded during
inventory. Staging acceptance tenant keys are documented as GitHub secrets;
their actual local availability must be checked without printing secrets.
Absence of shell variables alone is not evidence that rollout is blocked.

## Native asset reuse and runtime dependencies

`programmatic_runtime.js` is already a complete ordinary JavaScript child Worker
template with no Rust/Wasm import. It can live unchanged as a native asset of
the TypeScript Worker. Replace its single marker with a JSON string literal;
retain the exact rendered module SHA in persisted runtime identities. The parent
must port the durable admission, resource funding and proposal authorization,
not execute user source in the parent's scope. Its original one-request
full-duplex NDJSON channel preserves actual async continuations. Cache identity
is not durable JavaScript-heap recovery; cold loss must not replay effects.

`scripts/deploy-config.mjs` adds `worker_loaders: [{binding:'PROGRAM_LOADER'}]`
and Dynamic Worker tariffs when enabled. The base `wrangler.jsonc` alone does
not show this binding. Preserve `globalOutbound:null`, empty child environment,
no Node flags, explicit resource limits and empty tails because those are
existing product permissions, not new migration restrictions.

DeepSeek exact counting is more than a generic BPE call: it uses vendored v4/v4.1
compressed tokenizer assets plus DeepSeek recipe prompt rendering. Reuse the
data assets; a TypeScript implementation must preserve rendered byte structure,
media accounting and token IDs against the existing tokenizer journeys. A
character-count estimate is not compatible with exact counting or compaction.

Container calls use the DO's native `ctx.container`, port 8080 and the existing
authenticated workspace-daemon HTTP protocol. Preserve standard/basic runtime
profile selection, boot identity, dispatch-before-effect fences, checkpoint and
release acknowledgments. A request timeout is not permission to execute twice.

## Archive and rollback layout

The Rust Worker and CLI source, shared crates and vendored Rust dependencies are
under `legacy/`. The root Cargo workspace and lockfile still build them as an
explicit reference, together with the unchanged Linux workspace daemon. The
container Dockerfile includes the archived manifests needed by Cargo workspace
resolution and selects only `workspace-daemon`. The native Worker does not
delegate requests to the archive.

Offline SQL tests that extract Rust statements now point explicitly at the
archive. They do not prove the TypeScript adapters use those statements. The
build provenance tooling recognizes both historical and archived tree paths
without changing the fingerprint of pre-archive commits.

## High-value acceptance reuse

1. **Native Worker end-to-end:** adapt the Miniflare module declarations of
   `tests/worker/http.test.mjs` and fixture shim imports to the TS bundle while
   preserving existing assertions. It currently loads `worker/shim.mjs`,
   `index.js`, `index_bg.wasm` and multiple test-only DO subclasses explicitly;
   setting `WORKER_BUILD_DIR` alone cannot switch it to TS. The journey covers
   real D1 migrations, browser auth, BYOK, account/agent/session CRUD, provider
   SSE, tools, durable eviction, exact financial effects, Responses and Space.
2. **Cold recovery:** reuse `response-crash.test.mjs` (actual owned workerd
   process termination), execution-lease cold loss and in-flight non-replay,
   observer replay, steering, compaction and issued tool dispatch fixtures.
   Idle eviction is not a substitute for active-I/O hard loss.
3. **Capability journeys:** existing `programmatic.test.mjs`, hosted-code/image/
   search, MCP, file-search and conversation suites are executable behavioral
   specifications, not a reason to return generic successful placeholders.
4. **Independent wire contract:** locked official Python SDK validation of
   Responses objects/events, plus existing Node SDK journeys. Compare event
   order, handoff/continuation and retained opaque items, not only text output.
5. **CLI:** old/new invocation comparison should include command aliases,
   environment precedence, editable TOML, OAuth loopback/refresh, streaming
   output, downloads, errors and exit status; verify actual Native AOT publish
   and shipped Linux/Windows archive filenames. A successful `dotnet build`
   alone is not the requested artifact.
6. **Staging:** retain health exact-build identity and real authenticated
   management -> inference -> tool -> checkpoint -> release -> restore journey
   with both dedicated tenants. Local synthetic acceptance does not establish
   live Identity/Billing or deployed Container behavior.

For comparison, normalize only declared nondeterminism (fresh IDs and timestamps)
with a stable identity mapping. Keep statuses, error codes, pagination semantics,
money, event relationships and provider-call counts strict. Replay the same
deterministic provider fixture into both implementations with separate stores,
then compare public results plus financial state. This applies differential
testing directly to the rewrite rather than expanding an unrelated unit suite.

The opt-in native migration test seeds state with an actual compiled Rust
Worker, then changes only the modules while retaining the same local DO, D1 and
R2 identities. The retained GitHub Actions Worker artifact from run
`46039035860` passed this forward-only test: encrypted browser auth, original
Responses, journal, R2 content, idempotent observation and paid continuation
survived, with exactly two model actions and two 10-microUSD ledger entries.
This test does not make native-only writes readable by a downgraded Rust Worker.

The same test passed against the build of the exact archived baseline
`dfea8b1d5f4611206f95a9fca1579f7a96eb7022` (Rust 1.98.1 and worker-build 0.8.7,
Wasm SHA-256 `0a8985790a2dcb2e82c48f0a3e7db4131c4537590a81619621190b9a5dc6b8da`).
A separate hard-process crash test killed an actual Rust workerd mid-provider
stream and restarted with TypeScript on the same local storage. Sequence 4 was
already disclosed; cold recovery published a failed terminal at sequence 65,554
without issuing another provider request or settling an unknown completion.
The original pending reservation remained reserved. The native-to-native hard
crash variant also passed, and publishes only after storing its own events.

A second native process-kill case stops after the real provider completion is
durable but before it is settled. On fresh workerd, the same Response and
sequence reappear, and exactly one 16-token model charge is settled from the
known receipt. A distinct legacy-state fixture verifies the `compact:2` summary
receipt and resumes the first as-yet-undispatched model round with its original
run/event identity across two full worker restarts. The original terminal
projection has its own public GET/SSE fixture; it retains a pending old resource
hold until a late observation permits the same hold to settle.

The BYOK window suite uses the provider's exact counter against the same
prepared body used for generation. Count-only inspection does not allocate a
Session, and the fitted body disables upstream truncation. Old closed tool
call/output pairs are removed together; the old full journal, latest protected
user/developer context, and both historical forks remain readable across a
runtime restart. The deliberately synthetic byte-budget fixture sizes each turn
to leave room for the current dynamic catalog envelope.

```sh
npm run build:worker:typescript
RUST_WORKER_BUILD_DIR=/path/to/rust-worker-build node --test tests/worker-typescript/migration.test.mjs
```

Cloudflare accepted an inactive TypeScript candidate on the existing staging
Worker: Version `dd2cbfea-9611-4e04-a0d7-efb32b8461be`, uploaded entry SHA-256
`7937692b3db5106a38073fab460ca01f76f016e02d09292da74b9f82337ad606`.
The active deployment listing and `/healthz` response were identical immediately
before and after upload. This is upload/packaging evidence, not a hosted traffic
or paid staging acceptance result. No production Worker was modified.

The next checkpoint, version `ae5aeaf9-5b6a-4b07-ad94-10d3d7d5d165`,
uploaded with entry SHA-256
`6d4f892e9a2d95a8e839c1ee6c2432afd23fcaeb5961bc9b8074a8cc54b351c9`
and build ID `49903044fe29c179ce688d13161ba2a8463a1f52`. It is selectable
via a [Cloudflare version override](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/):
the staging allocation was then 0% TypeScript and 100% original version
`41ff577e-0f6a-425c-a407-5ad34c8b0f26`. The override served the expected
new build at `/healthz`, an identical public `/auth/config` document and
the original unauthenticated `/v1/models` status/code. The default staging
health identity did not change. This identifies the live edge, not a deployed
Durable Object migration: [actor version assignments](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)
follow the deployment allocation independently. No authenticated or paid
staging operation was dispatched. The 0% version is a tested checkpoint,
not a pointer to every subsequent working-tree change.

The full-suite 0% staging checkpoint was `b2c32bd7-9358-493a-8114-77f5a6985e3b`
(build ID `33bf6f6399a59893a44d60e44cde06aad51bde34`; entry SHA-256
`f881055cc659d73377f8a2bb1db7faba38b0a6fba3dfd3f88893d3c940767a84`).
It repeated the three edge checks above with no ordinary traffic shift. The
Cloudflare upload was 5,804.27 KiB uncompressed / 2,843.12 KiB gzip, with
reported startup 15 ms. The normalized module entry was byte-identical to the
Node 24.22.3 Miniflare regression bundle. The suite passed 202 checks with no
failures; the two real Docker/Jupyter cases are opt-in and were exercised
separately. The JSON Schema, SDK and storage checks used the locked fixtures,
including the exact archived Rust build for migration. The default local
`npm run dev` also started against both configured container profiles and
served `/healthz` after its cold image build.

The first full-traffic TypeScript staging version was
`808abf98-1b0b-4d30-bab8-40cfece5489d`
(build ID `b4eda0b780769f0828299e21b3e78c519621967b`; entry SHA-256
`a083310ed485bf4e21498fa984e053dc1131c046af6445465ced972246f3f54e`).
It adds the final legacy native-item projection: known original reasoning
is exposed only through the authenticated owner-sealed handle, under its
original response/round item ID, while the raw item and provider ciphertext
remain private. Actual cold Session GET/SSE, replay-stable handle bytes,
single original financial settlement and rejection of mismatched original
provider bindings were checked. The updated local and uploaded module entries
are byte-identical.

On 2026-11-30 at 17:22 UTC, the same version moved from 0% to 100% ordinary
staging traffic. Two preflight reads found zero open run holds, active execution
leases, reserved Conversation writers, pending provider receipts, and pending
file ingests. Both public health endpoints served the exact new build after
the cutover. Native CLI discovery and public auth configuration remained
compatible; an invalid API key returned `401 authentication_error`, login
redirected to staging Identity with PKCE S256, and a synthetic callback without
an authorization claim returned `400 invalid_callback`. These checks did not
use an account login or dispatch a paid model. The original Worker version was
listed at 0% at the first cutover, not as a state-safe automatic rollback.
Production was not changed.
These five aggregate reads were staging cutover checks, not a scan of every
private Durable Object or a proof that a live program can survive replacement.

At 17:31 UTC the native deploy command activated version
`cc1ced6c-f5b9-4d41-a7c4-7d2ed6602bee` at 100% (build ID
`a5b2e6889b17aa199fd676d32d6c69e99b529523`; tested entry SHA-256
`c1c4c0157d332552a909fe252570a8fed2141472f3add8b4db0e4679f531a69a`).
The final six compatibility scenarios passed on this entry, including replay
of 129 paid native output items across the
[128-key per-read limit](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
The preview and actual upload matched the tested entry. A wrong digest failed
without changing traffic; both public hosts reported the exact deployed build.

The last migration increment verifies the archived Rust Worker and native Worker
against the same deterministic provider. Ordinary historical forks keep the
frozen journal boundary, pending client call ID and original system instruction
bytes. Closed `dynamic_v2` native history is transferred only with the original
Agent and provider binding. The complete second provider `input` is identical
to Rust's, including private reasoning and registered-context positions. Tests
also cover cold reloads, cross-Agent requests and changed BYOK bindings; rejected
transfers do not create another provider call. See the
[Responses implementation notes](implementation/typescript-responses.md).

At 17:48 UTC, staging switched to this exact compatibility build at 100%:
version `3891b2e3-406b-45d4-ab02-4a96e3f50c2f`, build ID
`b49696fc90468b107fec1f05828e3566919a2f3e`, entry SHA-256
`8cb7032a2f2e4140d77112eb0998d841e35ed4607d59fa8834fbb08b78c8169e`.
Twenty focused runtime scenarios passed on the exact deployed entry; an earlier
broad Node 24 checkpoint passed 202 checks, with opt-in Docker and large-file
journeys exercised separately. The digest-guarded dry run and upload matched
the tested entry, the five staging preflight counts were zero, and both public
health endpoints reported the exact new build. The 5,824.65 KiB bundle
compressed to 2,847.16 KiB and Cloudflare reported 15 ms startup.

The next acceptance run passed 211 checks with real Docker workspace and 16 MiB
retrieval enabled. Both opt-in Jupyter scenarios passed on separate runs, one
with a retained 16 MiB artifact. Replaying the same persisted journal and
workspace operation against actual Rust and TypeScript matched the page and
view/ETag contracts and reused the original commit/restore identity without
another daemon operation or payment. The latest adoption tests also cover
paid native compaction, undispatched native responses, prepared Conversation
cleanup, terminal attachment release, and cold programmatic cancellation.

At 18:12 UTC staging activated version `9622db74-fca3-4513-bb3f-8d633d643adc`
at 100% (build ID `bb2c5b3658a515b14693c9e07bb67f387950e768`; entry SHA-256
`59fc90cca6da62fca46475ca2ecc95c0b5250c9fccd3d80385949d95d27eaf35`).
The exact staged entry passed 27 focused scenarios, matched both realm previews
and the actual uploaded module, and served the expected build on both public
hosts. All five previously described staging cutover counts were zero.

Entry `c0caa836eb5b47c1a81f623906c0f4df685a4275b0f83939efa27007f090d096`
then passed 234 integrated checks, including a real Docker workspace and a
16 MiB storage ingest with 7,121 chunks. The sole assertion failure expected
`pending_local_calls` on `/status`; that field belongs to `/view` in the archived
Rust service. Correcting only the test and rerunning on the same entry passed,
for 235 verified checks with two opt-in scenarios skipped in the integrated
run. The two Jupyter product journeys were also exercised separately. The
sealed entry and its four reachable modules were byte-identical after the
canonical production `no_bundle` dry-run (2,861.13 KiB gzip, no upload).

At 19:05 UTC staging activated version `66cb7521-e018-4b9b-8da9-e45659fad73d`
at 100% (build `444e221e0bf9393dc861b6f8a03bf0d8fe552483`). The uploaded
entry had the same `c0caa836…d096` digest; both public hosts confirmed the
build. The five staging cutover counts were zero, the auth discovery document
was unchanged, and an invalid synthetic token returned the same original 401
body. Cloudflare reported 13 ms startup. No paid live request was made.

At 19:15 UTC staging activated version `d8e49119-bf81-48e6-9133-d266beb47501`
at 100% (build `24090208b425afafc0a4660b448db079ad786e3c`; SHA-256
`569543ff9d310836b8406b60e146ce7d86510e0aa7953e69d7890a58dca40ed6`). The
same entry passed all 39 focused compatibility tests and matched staging upload
and production build previews. The increment preserves archived final and
partial images through the original owned R2 references, and recovers a closed
registered Time round without repeating the original time query or model charge.
Both hosts, the unchanged auth config, the old unauthorized payload and all
five zero cutover counters were checked again. Production was not changed.

At 19:30 UTC staging activated version `5ca18335-4508-470f-bc58-4e33714756d2`
at 100% (build `59bd7f59e3235fef7c12ac156249dbea42172dfb`; SHA-256
`68d9e329b92e6a9ea2fc1a356195c0bda709c9d12b866c29bd34a9648e306654`). All
44 focused checks passed. The added test takes a real archived Rust image
terminal at canonical clearing and repeats after a durable transfer receipt but
before cleanup accounting; the original assets and paid receipts stay intact,
and a cold retry settles only the original cleanup hold. The entry was identical
in the staging upload and production preview. Both public hosts, auth config,
original unauthorized payload and all five zero cutover counters were verified.

Historical static workflow assertions are tracked separately from native
acceptance. The nine assertions in `scripts/workflow-contract.test.mjs` already
fail on an exact copy of the pre-archive reference configuration. The selected
deployment configuration and CLI release assertions pass on the rewritten
checkout; `actionlint` covers the actual workflow YAML.

The Linux x64 CLI is a stripped Native AOT ELF; its dynamic dependencies are
the platform C and math libraries, not .NET. The checked distribution archive
matches its SHA-256 sidecar and contains the tested executable. Against the
checksum-verified public Rust v0.3.0 executable, the archive's CLI matches 85 help
paths and 25 parser/exit cases. Eight executable fixture journeys and a separate
real Linux Secret Service login/refresh/logout journey passed. The Windows
runner and Windows Credential Manager implementation are wired into CI. An
independent diagnostic `win-x64` PE built with the Linux-hosted 10.0.404 ILC,
the Windows runtime packs, LLVM's COFF linker and official Microsoft CRT/SDK
libraries has an empty CLR header and executed `--version` and `--help` on
actual Windows Server 2025. This is separate from the supported Windows-hosted
MSVC build and from a completed credential journey. No existing release assets
were replaced.

Actual Windows stdio exposed two compatibility differences hidden by text-mode
tests: the archived CLI emits LF and uses `magents.exe` in Usage. The final
cross-built diagnostic PE uses UTF-8 without a BOM, LF and its invoked filename.
Its SHA-256 is `66d8fa62c79aafa803fb05af6ecd51bc617ab9a4a66bb744319c58f6957e2058`.
Raw redirected Windows `--version` and full root `--help` output matched the
published Rust executable byte for byte. The original executable needed its
official app-local VC runtime DLL; the Native AOT executable ran without it.
The exact final PE also passed all eight CLI and workspace journeys under
`NT AUTHORITY\SYSTEM` on Server 2025: actual HTTP/count/compact/Conversation,
local configuration, Responses submit/recovery/streaming, binary transfer,
long Windows paths and content identity. The QEMU-only fixture timeouts were
scaled while source, executable, requests and assertions were unchanged.
The standard three-file ZIP, SHA-256
`d84352bba08952c283a8a66abcddcec539c590b207116a9fc3e545fc66f13823`, unpacks
to the same verified PE. Its metadata records the cross-compilation and real
Windows validation hosts separately.
The checkout's standard package helper also completed on that Windows guest
using the same PE, SDK 10.0.404 and genuine Git metadata, and the archive was
extracted and run on Windows. The standard-helper ZIP SHA-256 is
`30c9d29ceef67af5387074b843ad01243dc9aed310ad281ae9a75a235ba22130`;
its `magents.exe` SHA-256 is identical to the diagnostic distribution above.
On that exact Windows PE, a seeded loopback test also exercised the real
Credential Manager across the published Rust and native C# binaries: both read
the same expired credential, C# exchanged the original refresh token once, Rust
read the rotated credential, and each binary could delete the shared entry.
The test verified UTF-16 storage and Enterprise persistence through Win32.
It passed separately under SYSTEM and an actual standard local Windows user
with its own loaded profile, and is not by itself a Windows PKCE/TLS login
result. The Windows test fixture now derives the same slash-terminated
API-origin key used by both product binaries, rather than confusing the issuer
URL with that key.

A separate from-zero run on that standard user's profile passed actual TLS
OIDC discovery, PKCE callback, RS256/nonce/`at_hash`, Credential Manager
persistence and metadata-preserving re-login, refresh, original Rust credential
interop, and logout. The test CA was explicitly approved through the native
Windows CurrentUser Root dialog and removed afterwards; no application TLS
verification was disabled. The exact PE from both archives was tested. The
Windows-hosted MSVC publisher was investigated separately and did not produce
the executable in these archives.
The two hosted Windows CI OAuth steps explicitly select an ephemeral
LocalMachine test CA store to avoid the CurrentUser consent dialog in an
unattended desktop. The fixture removes only its own fingerprint and otherwise
defaults to CurrentUser. The selection relies on the documented administrator
context of [GitHub-hosted Windows runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#administrative-privileges)
and the [Windows trust-store inheritance](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/local-machine-and-current-user-certificate-stores),
not an override of the CLI's validator. The two exact `certutil` commands
completed headlessly on the Windows guest, adding and deleting the same test
fingerprint without a certificate confirmation dialog.

The verified Linux x64 package built with SDK 10.0.404 has archive SHA-256
`8891483801798df8b23de0f1e77a2698a51ae427e76ae6a013393cb000f4b4d6` and
executable SHA-256
`d4c81faf46415b23431217c5c4ed293a1789087f91312bfd6c20cfe31de4b0ea`.
The extracted binary's eight CLI and workspace journeys passed. A further 26
OIDC cases compare actual TLS login with the exact archived Rust release source
and C# Native AOT on real Linux Secret Service. Only the archived transport was
instrumented to trust the synthetic local CA. Token validation and credential
handling were not replaced by a mock.

`npm run deploy:staging` uploads and activates the TypeScript Worker. Use
`npm run deploy:staging -- --dry-run` to inspect the build without uploading,
or `npm run upload:staging:typescript` to upload an inactive version without
shifting traffic. Use `--expected-entry-sha` to require the assembled entry
to match the tested SHA-256 before changing traffic. The **Native rewrite
checks** workflow offers an opt-in staging deploy: it tests first, requires the
same worker entry digest in the deploy job, and checks the public build ID.
The historical **Deploy** workflow still supports its direct DeepSeek staging
probe, but directs staging deployments to the native workflow. Production's
deployment path remains unchanged.

The native commands apply the shared runtime binding renderer, including all
six hosted capabilities enabled in staging, and set `BUILD_ID` to a 40-hex
fingerprint of the effective configuration and source. This identity is a
source snapshot, not a Git commit. These commands do not apply D1 migrations,
deploy Container changes, or alter routes.

`npm run build:worker:production-preview` locally compiles the same TypeScript
entry with the checked-in production runtime, distinct D1/R2 bindings and
production identity. It always uses Wrangler's dry-run path and cannot activate
or upload a production Worker. The reviewed **Deploy** workflow now selects a
distinct same-source `worker-typescript` artifact and verifies the entry and
reachable modules before using `no_bundle`. Historical Rust artifacts still
serve as reference evidence and cannot be selected as the production entry by
that workflow or `npm run deploy:production`. The canonical Wrangler file
defines bindings without choosing a Worker entry. Use an explicit archived
command for Rust; a bare Wrangler deploy cannot pick the archive implicitly.
See [production assembly](deployment.md).
The checked-in production configuration was exercised with a `no_bundle` dry-run.
The initial live cutover used the version-only promotion recorded below, not
the GitHub workflow.

Rebuilding the archive provides a binary-level rollback artifact, not a proof
of reverse state compatibility after new writes. In particular, active
TypeScript execution data inside `session.v1` has different private fields
from Rust's `RunState`; never treat an older version deployment as a
state-level rollback of active execution. The tested migration is forward.

### Initial production cutover (2026-12-01)

Production deployment `01301778-558e-4ae2-8738-b58c2e1cb3e9` assigned
100% to Worker version `af0968dc-091b-4403-b483-b1352a59d78c` at
03:49:24 UTC. It superseded Rust version
`8c470bc9-5ddf-40e7-8118-58bcf26d75aa`. That version is a code rollback
reference, subject to the reverse-state limitation above.

The operator verified the sealed staging snapshot
`59bd7f59e3235fef7c12ac156249dbea42172dfb` (not a Git commit) and compared
the uploaded entry and its four executable data/Wasm modules byte for byte.
The entry SHA-256 was
`68d9e329b92e6a9ea2fc1a356195c0bda709c9d12b866c29bd34a9648e306654`.
Staging remained on `5ca18335-4508-470f-bc58-4e33714756d2`. The normal
GitHub workflow's retained Dashboard and container baseline artifacts had
expired, so the operator used Wrangler version upload and activation without
claiming a GitHub CI receipt or rebuilding unrelated components.

Use the named Wrangler environment (`--env production`) for this service.
Flattening the configuration changed the generated container application names
even though the Durable Object class names matched. The flattened candidate
was never activated. The activated version matched the prior production version
in all bindings and runtime metadata except the two build identity variables.
No D1 migrations, secret updates, container rollout, trigger deployment, or
non-versioned settings sync was performed. The deployment used the
[30-second deferred Durable Object code update](https://developers.cloudflare.com/durable-objects/deployments/durable-object-code-updates/).

Immediately before and after the switch, D1 reported zero open run holds,
active execution leases, reserved conversation writers, pending provider
receipts, in-progress file ingests, and running sessions. Both production
domains reported the new build on `/healthz`, returned the same
`/auth/config` and invalid-key `401` response as before, and the Dashboard
served identical HTML and entry JS/CSS with its existing cache policy. This
was a production smoke check, not a paid provider acceptance run. No CLI
release or source publication was part of the cutover.

On the subsequent release audit, both public origins were still serving that
build at 100%. The Cloudflare script-content response matched the recorded
SHA-256 of the entry and all four runtime modules. GitHub Deploy run
`46601898105` was the separate staging request from the old Rust branch. It
stopped at provenance verification (`missing_or_duplicate_artifact`) and
did not replace any Worker version.

## External references informing the migration

- [Cloudflare Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/): namespaces carry storage independently of implementation language; rename/transfer/deletion are explicit lifecycle changes. This project should retain its existing migration representation during the rewrite rather than combine that work with a lifecycle-format change.
- [Worker Loader API](https://developers.cloudflare.com/dynamic-workers/api-reference/): `get` caches by identity without promising an immortal isolate; omitted outbound configuration inherits parent network access. These details explain the existing explicit child configuration and no-replay recovery model.
- [McKeeman, Differential Testing for Software, 1998](https://www.cs.tufts.edu/comp/150FP/archive/bill-mckeeman/DifferentailTesting.pdf): use the existing implementation as a behavioral comparator and investigate disagreements; agreement is evidence for the selected workflows, not proof of complete equivalence.
