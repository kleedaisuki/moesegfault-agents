# Native Worker billing

`../billing.ts` uses the existing D1 financial schema and triggers. It does not
migrate, reset, or reinterpret account balances. MicroUSD and resource products
are computed with `bigint`; money crosses D1 as decimal text and is cast inside
SQLite, including balances returned to callers.

## Ownership and lifetimes

- `ensureAllowance` reads server-owned subscription snapshots. The SQL grant and
  replacement operations are ported from `allowances.rs`, including expected
  window fencing, strongest entitlement selection, fixed paid slices, free
  monthly subsidy, paid replacement and vintage-preserving expiry.
- `beginRun` admits resources and concurrency before remote service discovery.
  `reserveRun` reuses that run hold and holds model credit separately per
  completion event. Model prices are frozen in the completion reservation's
  `request_hash`; the completion ID retains the SHA-256 tuple encoding. Multiple
  tool rounds pass distinct completion event keys, not distinct run IDs.
- `settleRun` records only the completion hold. It never settles the resource
  hold or declares execution finished. An uncertain provider outcome keeps its
  model hold; `endExecution` releases concurrency independently.
- `requireResource` runs before a chargeable effect; `recordResource` appends an
  exact idempotent event before marking its observation complete. `finishRun`
  requires at least one observation and rejects pending measurements.
- `reserveAccountResources` uses the established maintenance key and account
  hash for operations without a fabricated session or model. Callers still
  declare, measure and finish their I/O.
- Retention is independent of an active run: object registration follows actual
  PUT, removal follows actual DELETE. `reconcileStorage` journals an immutable
  tariff-pinned interval before trying to fund it; insufficient funds block new
  work without deleting user data. The cursor and 64-object batch bound each
  scheduled invocation. Long intervals split at signed SQLite quantity limits.

Input reservation bounds are supplied by the execution runtime. A byte upper
bound is conservative for funding but is not an exact tokenizer; the caller must
preserve the documented model/context admission contract.

## Verification

`node --test tests/worker-typescript/billing.test.mjs` executes the native module
inside Miniflare with every production D1 migration. The journey covers grant,
reservation replay, completion plus measured resource settlement, settlement
replay, Free-to-Pro replacement preserving spend, and retained-object interval
settlement/replay. It also races two Free admissions, verifies local execution
release does not refund uncertain money, proves failed completion funding makes
zero provider calls and leaves no newly acquired hold, and recovers missing
upstream cost plus a pending resource observation. `usdToMicrousd` accepts decimal/exponent strings and rounds
up once without floating-point multiplication. The same journey checks an exact
u64 rational tariff straddling 2^53 and a model rate beyond JavaScript's safe
integer boundary after its immutable receipt is stored and read back. The shared
JSON codec retains numeric source spellings; the wire tariff remains JSON numeric
rather than silently changing to string-valued fields.

## Allocated-vector retention clock

`storage/vector-clock.ts` owns the migration-0024 allocation clock. Ingestion
starts it only for its still-live owner-bound staged generation/lease; deletion
closes it only after canonical chunk metadata has actually been removed.
`requirePaidVectorStore` blocks additional retrieval/admission for a store whose
clock has a pending debt. Closing does not erase accounting history.

Each clock pins the complete resource tariff snapshot. The billing quantum is
`denominator / gcd(numerator, denominator)`. Maintenance charges whole quanta
and carries fractional dimension-milliseconds; only actual closure rounds the
remaining fractional charge up. Intervals split at the signed SQLite ledger
quantity limit without gaps. Every tick is durably serialized before its hold
and ledger, using the original Rust tick field order and `vector-storage:HASH`
identity. A paid tick whose clock update fails reuses its settled financial
receipt instead of charging again.

Dimensions, carries, tariff arithmetic and tick JSON quantities remain exact
`bigint`/decimal values. Native D1 acceptance is
`tests/worker-typescript/vector-clock.test.mjs`: one hundred tiny observations
produce no intermediate rounded charges; a failed final clock publication
retains the paid pending tick and owner-visible debt, then retries once; two
signed-64-bit-maximum intervals settle without quantity precision loss.

## Bounded file-ingestion funding

`storage/file-funding.ts` preserves migration-0028 immutable generation/effect
plans. Attempts acquire an independent I/O turn hold. Staging uses D1-only
pricing; conversion, embedding, upsert and visibility acquire their separately
quoted platform allocation before dispatch. A large document therefore does not
try to pay every embedding batch out of one fixed 20,000-microUSD hold.

Plan IDs retain `file-ingest:GENERATION:SHA256(owner,store,file,generation,operation)`
and the original quoted-pricing request hash. Replays read that exact tariff and
quantity/call count, even after deployment pricing changes. Per-call rounding
precedes multiplication by the quoted native call count. Funding failures pause
the existing generation with the provider quote plus required resume I/O credit;
explicit retry resumes its retained plans, not a new paid generation.

`settleFileFunding` settles only wholly known observation sets and releases
unused abandoned/aged I/O turns atomically against new declarations. Unknown
provider observations keep only their own bounded hold. Upsert reconciliation
accepts existing paid effect identities and the older generation-wide hold
format. Financial plan bookkeeping unwraps the metered D1 proxy; operational
chunk/source SQL remains metered by its owning attempt/staging hold.

`tests/worker-typescript/file-funding.test.mjs` runs actual migrated D1/workerd:
a 16-MiB embedding allocation quotes 262,144 microUSD; two separately rounded
visibility calls quote 62; deployment-price changes do not repurchase old plans;
insufficient credit makes zero provider calls and pauses with exact resume
credit; pending upsert observations remain held and settle once when known.

## D1 accounting round-trip budget

The proxy batches pending read/write declarations and observed read/write receipts
using the original resource journal SQL. A product query makes three D1 calls:
declare, product query, observe. Accounting acknowledgement recovery retries only
the accounting batch, never the product query. Each wrapper instance owns a random
observation namespace so actual recovery re-reads are not mistaken for retries.

Reproduce with `MAGENTS_BILLING_COMPARE_SCALAR=1 node --test tests/worker-typescript/billing-performance.test.mjs`.
On Node 26.13.0 with local Miniflare/workerd, 20 measured SELECTs after three warmups
used 60 calls / 220 statements in 121 ms versus scalar accounting's 340 calls /
340 statements in 466 ms. Both recorded exactly 23 rows read and zero written;
all observations settled. Latencies characterize this local fixture, not remote D1.

## Session-scoped maintenance

`reserveSessionResources(env, owner, sessionId, operationId, amount?)` funds a
bounded observer/maintenance operation without acquiring a model-run concurrency
slot. Its `maintenance:{operationId}` identity and UTF-8 length-prefixed
owner/session request hash match the original reconciliation contract; it retains
the Session attribution and the caller's pinned resource-pricing snapshot.
Accounting uses the unwrapped financial database. The account-scoped helper's
identity and attribution are unchanged. Callers declare/observe only the actual
read boundary and finish its hold, rather than bill the lifetime of a subscription.
