# Native auxiliary Responses operations

`apps/worker/src/auxiliary.ts` owns standalone input counting and account-scoped
compaction. These operations do not create Sessions, Conversations, workspace
files, or mutable generation history.

## One renderer, one owner

Counting uses the generation transport's `preparedProviderRequest` after
owner-scoped attachment resolution and service compaction expansion. This keeps
pinned instructions, per-call instructions, registered tools, caller tools,
native opaque items, and resolved file text aligned with generation. Existing
Response anchors are read from the Session's immutable context route rather than
its paginated public input list. The pinned model and workspace remain immutable;
current instruction/tool revisions are selected read-only from the authoritative
Agent configuration journal. Ordinary previous-response continuation explicitly
ends the old per-call override; explicit compaction preserves that override
inside its authenticated state. Historical runtime frames remain immutable and
cacheable: the latest ended/replacement frame determines the active scope.

The standalone API retains its native Responses-only eligibility and uses
`/responses/input_tokens`. Redirects are observed, not followed. DeepSeek's
supported model profiles are counted locally with the bundled official assets
and native TypeScript renderer; unavailable profiles return an explicit error,
never a character-count estimate.

DeepSeek standalone compaction selects its purpose-specific nonthinking
Anthropic Messages transport while retaining the original generation model and
credential identity. Source JSON is delivered as inert context; images are
separate image blocks rather than base64 text in that JSON. Its model
reservation uses rendered source tokens rather than the full model window.
Large `detail=low` images are normalized with the original Triangle sampling
and post-resize EXIF orientation before the Anthropic transport. PNG/JPEG/GIF
use JavaScript codecs; WebP uses a checked-in decoder-only libwebp 1.6.0 module,
not archived backend code. See `apps/worker/vendor/libwebp/README.md`.

## Paid-dispatch journal

The deterministic operation ID retains the original SHA-256 framing:
`account-compact-v1\0`, big-endian 64-bit owner byte length, owner bytes, key
bytes. The actor serializes only first initialization; followers share its one
in-process advancement promise.

| Persisted phase | Allowed recovery |
| --- | --- |
| accepted | Prepare, fund, then persist in-flight before provider I/O |
| in_flight with no durable result | Fail the original key; retain unknown model funding and release local execution |
| known/result present | Reconcile original accounting and project output; never dispatch inference again |
| complete/failed | Replay exactly the recorded terminal result |
| expired | Keep a tombstone while deleting private context/output; the key cannot reopen work |

Known provider output is journaled before financial settlement. Missing required
wire usage detail is a terminal projection error only after known model usage is
settled. Transient accounting/storage failures may retry settlement from the
known result. Permanent usage/accounting conflicts remain fenced. Local
execution occupancy and uncertain funds have separate lifetimes.

The actor reads original Rust `compact.result.v1` KnownResult chunks, reconstructs
its original `completion:<operation>:compact` reservation and event identity,
and settles those receipts without making another provider call. Existing
complete output chunks and sealed `mcmp1.` state retain their old wire formats.

## Acceptance

`tests/worker-typescript/auxiliary.test.mjs` runs the native Worker with all
existing D1 migrations and real SQLite Durable Objects. Its test-only actor
subclass seeds original-format receipts and triggers retention expiry; production
contains no test endpoint. Focused journeys cover concurrent/replayed requests,
read-only exact counting, local DeepSeek count, authenticated compact-state
restoration, missing-detail settlement, expiry tombstones, known legacy recovery,
and unknown legacy dispatch fencing. It also reuses the original SDK auxiliary
journey so count/generation rendering differences are observable at the provider
boundary rather than hidden behind implementation mocks. Three old literal
instruction-absence assertions were corrected only after the exact original
Rust Worker reproduced their failure: dynamic context preserves old text but
appends an explicit ended/replacement frame. The corrected SDK journey passed
against both original Rust WASM and native TypeScript, with no production
history pruning.

`tool-bindings.ts` is the shared hosted-definition lowering boundary for Session
and standalone counting. MCP, web search, code interpreter, image generation,
and file search are rendered as the same harness-owned function aliases, in the
same order, before registered-tool and discovery encoding. Count preparation
reads owned profiles, credentials, and vector-store metadata; it does not create
a Session, pin a file, allocate a container, query Vectorize, or invoke a tool.
MCP declarations are freshly discovered under a separate account-funded worker
observation and have encrypted authentication headers removed after discovery.
Workspace-daemon code capabilities use the same account-level metadata funding.
Session retains its own executable MCP snapshot, never the credential-cleared
count snapshot. The acceptance journey compares the complete upstream tools and
native input from one request across count and generation, including all five
hosted families, and checks that account-level discovery funding has settled.

Incoming retained native item references are resolved with the same owner,
agent-pin, provider-binding and retained-source checks as generation. Their raw
provider items are counted rather than public handles or rewritten summaries;
invalid references return `unresolved_native_item`. Already trusted history from
a previous response or authenticated compaction is not reinterpreted as a new
public reference.

The transport choices were checked against the providers' primary documentation:
[DeepSeek's Anthropic compatibility](https://api-docs.deepseek.com/guides/anthropic_api/)
uses its `/anthropic` base and explicit `thinking.type` controls. Anthropic's
[token counting contract](https://platform.claude.com/docs/en/build-with-claude/token-counting)
confirms that count rendering includes system context, tools, and media; this
supports sharing the actual generation renderer rather than counting text alone.
The platform's existing standalone API still rejects non-Responses generation
protocols, matching the original route's eligibility check.
