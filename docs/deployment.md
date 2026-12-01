# Deployment and release discipline

## Environment boundaries

Staging and production have separate Workers, D1 databases, R2 buckets, Identity clients, signing keys, encryption keys, Billing issuer/audience configuration and hostnames. `wrangler.jsonc` contains public resource identifiers only. Production registrations and secrets must exist and staging acceptance must pass before production delivery.

Initial resources were provisioned in the Cloudflare account belonging to this repository's operator. Production is activated only after release approval; the verified initial release is recorded below. Re-running deployment must not recreate databases or overwrite encryption keys. Changing `DATA_ENCRYPTION_KEY` without re-encrypting existing data makes BYOK and OAuth token envelopes unreadable.

## GitHub Actions

`CI` computes affected areas from the actual Git diff. Documentation-only changes do not rebuild the platform; dashboard-only changes do not build containers. Native Rust checks, wasm/Worker builds, dashboard interaction tests and isolated container journeys run independently. Cargo, npm and Docker BuildKit caches are keyed by their real inputs. Actions are pinned by commit; Dependabot reviews updates.

Measured feedback cost in normal CI `40647641984` (2026-10-28): validating/installing
the exact Worker build tool took 107 seconds, release packaging took 197 seconds,
and the three selected new controlled journeys took 7 seconds. Tool bootstrap
and release-artifact reuse, not broad test pruning, dominate this example.
Fixture-only corrections reused exact Worker `12799584371` in `40653880540`
without another Rust/Wasm build. Keep verified artifact identity independent of
test-source edits; do not rebuild merely to adjust a fixture or inspect a known
operation's financial state. These are individual job timings, not a CI latency SLO.

Schema-only changes run the native SQL checks and compiled-Worker integration,
without rebuilding the container. Responses and Space SDK contract changes run
the tooling lane; deployed journeys are also collected there to catch invalid
imports before delivery. Python 3.13 jobs share the lock-keyed pip download cache
through [setup-python](https://github.com/actions/setup-python#caching-packages-dependencies),
but create a fresh virtual environment and install the locked requirements on
every run. Acceptance state, credentials, transcripts and test output are never
dependency-cache inputs.

The compiled-Worker lane also validates actual Responses objects and streaming
events against the locked official Python SDK, rather than relying only on the
Node SDK's permissive runtime parsing. It reuses the same pip download cache and
sets `MAGENTS_SCHEMA_PYTHON` for the fixture subprocess. The existing Rust library
test writes the bounded data-flow workload receipt; CI uploads it separately as
`performance-v3`, never under the `worker` release artifact, so artifact directory
roots and exact-source deployment layout remain unchanged. These workload figures
are synthetic transfer measurements, not production latency or CPU benchmarks.

Staging delivery requires both dedicated tenant credentials before changing
infrastructure. After rollout, the public health build must match the exact CI
source before the original Chat Completions, Responses and Space journeys run.
Both the locked Python SDK and the pinned official Node SDK exercise Responses;
the latter runs on the same Node 24 toolchain as Worker tooling.
All selected staging cases are mandatory (`MAGENTS_TEST_REQUIRE_ALL=1`): a missing
opt-in or skipped prerequisite fails acceptance instead of producing a green
deployment with untested features. Local collection and explicitly opted-in
manual tests retain their normal skip behavior. Production promotion still uses
the successful exact-source CI artifacts; a docs-only green run is not sufficient
because it does not supply the required Worker/dashboard artifacts.

Dashboard browser journeys use the Ubuntu 24.04 runner's installed Google Chrome through the existing Playwright executable-path option. The step logs the actual browser version and fails if it is absent; all interaction tests remain mandatory. This avoids re-downloading system fonts through the runner's slow APT mirror (over eleven minutes for 25.9 MB in run `39985741803`; the six browser journeys took 12.2 seconds). This tests the maintained Chrome channel, not an exactly pinned browser build. See the [versioned runner image manifest](https://github.com/actions/runner-images/blob/ubuntu24/20261012.334/images/ubuntu/Ubuntu2404-Readme.md) and [Playwright's Chrome support](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge).

### Native TypeScript release assembly

Staging uses **Native rewrite checks** and `npm run deploy:staging`; its tested
entry digest is required before traffic changes. **Deploy** remains the manual,
environment-approved production assembly entry point. Its `source_run` must be a
successful normal **CI** run on the exact selected commit, including the
**TypeScript Worker** job and its distinct `worker-typescript` artifact. The
archived Rust `worker` artifact remains reference evidence for the existing
incremental checks; it is not the deployed native backend.

The native job assembles the same entry with staging and production bindings,
checks equality, runs changed Worker/fixture contracts, and seals the release
with `scripts/worker-artifact.py`. The manifest identifies the TypeScript
implementation, source SHA, entry SHA-256, and every module. Packaging traverses
the compiled entry's actual static/dynamic imports rather than sweeping old
content-addressed modules from a reused build directory. Source maps are retained
separately. A stale Rust artifact, missing native job, changed module inventory,
or different candidate source cannot enter the native deployment path.

Deploy retains the existing recomputed component provenance and daemon/dashboard
artifact checks. It separately verifies the native CI/artifact identity before
infrastructure work, then records the deployed native Worker under
`artifacts.worker`, keeping the old Rust component receipt as
`legacy_worker_reference`. Daemon and dashboard source identities remain
independent. `scripts/deploy-config.mjs` points at the verified release entry
with `no_bundle: true`, so promotion does not rebuild or rewrite its code.

`npm run deploy:production` calls the same guarded native promotion command. It
requires the explicit production environment, successful same-source CI identity,
adopted component provenance, intact native modules and the rendered native
configuration. `-- --dry-run` retains those checks while prohibiting upload and
container rollout. Bare `wrangler deploy` against canonical `wrangler.jsonc`
has no entry point. Production publishes the sealed TypeScript entry from
`main`; the archived Rust runtime is selected explicitly for local comparison.
Missing environment-paired secrets stop delivery before infrastructure changes.
Container images are published before the Worker changes because their rollout
is not transactional; the exact tested daemon image is still reused.

Local assembly verification on 2026-11-30 used canonical production bindings,
placeholder immutable registry identities, and Wrangler's `--dry-run
--containers-rollout none`. The entry plus four imported binary/data modules
were byte-identical after assembly (5,888.70 KiB total, 2,858.58 KiB gzip for
that checkpoint). Selecting only reachable modules removed three obsolete
modules that otherwise increased gzip upload to 6,538.59 KiB. No production API,
upload, deployment, or release publication was performed. Reproduce this
non-mutating assembly with a sealed artifact and the rendered production config;
the log is under `.temp/worker-typescript/promotion-production-preview-selected.log`.

After the real container journeys succeed, CI uses standard
[`docker image save`](https://docs.docker.com/reference/cli/docker/image/save/)
and gzip to preserve the tested image, checks a save/load roundtrip, and retains
the compressed image artifact for seven days without redundant ZIP compression.
Its receipt contains the source SHA, immutable local tag, platform, Docker
image/config ID and compressed archive SHA-256, but no environment or credential
fields. Deploy verifies the receipt and archive hash **before** Docker load, then
checks the loaded image identity before Cloudflare publication. The image/config
ID is not represented as a registry manifest digest; registry publication remains
separate evidence. Staging and production use the same accepted `source_run`.
Deploy never rebuilds the container or falls back to a different run. Missing or
expired artifacts require a new full CI run and staging acceptance, not silently
regenerated production binaries. This removes a redundant image build from each
environment rollout while keeping dependency updates inside tested CI.

### Artifact-only Worker diagnostics

The existing registered CI workflow has an optional `diagnostic_run` dispatch
input. It replays current non-secret fixtures against a retained Worker artifact,
without Rust/Docker builds, deployed credentials or infrastructure changes:

```sh
gh workflow run ci.yml --ref BRANCH -f diagnostic_run=40116721317
```

Using an existing workflow avoids GitHub's
[default-branch registration requirement](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
for newly added workflows. The source must be a completed trusted same-repository
CI run with an unexpired `worker` artifact; failed CI is intentionally allowed
for diagnosis. The receipt distinguishes binary source SHA from fixture source
SHA. Diagnostics use an isolated concurrency group, skip every normal CI job,
and publish only a distinctly named diagnostic artifact. They cannot cancel an
ordinary build or authorize a release.

Deploy rejects the diagnostic run-name prefix and, before downloading artifacts
or changing infrastructure, requires all six normal CI jobs (`changes`, `rust`,
`worker`, `dashboard`, `container`, `tooling`) to be completed and successful at
the exact source/run identity. Skipped or missing jobs are not release evidence.
The Jobs API lookup is bounded to one 100-job page and fails closed if incomplete;
this workflow has six required non-matrix jobs. This also excludes docs-only or
partial green CI from the full-release path.

```sh
gh workflow run ci.yml --ref main
gh run list --workflow ci.yml
gh workflow run rewrite.yml --ref main -f deploy_staging=true
gh workflow run deploy.yml --ref main -f environment=production -f source_run=RUN_ID
```

The deploy environment serializes releases and never cancels an in-flight rollout. Configure protected reviewers for the GitHub `production` environment. Do not deploy an unreviewed arbitrary branch to production.

### Required GitHub secrets

| Secret | Purpose |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Least-privilege Worker, D1, R2, routes and Containers delivery |
| `CLOUDFLARE_ACCOUNT_ID` | Target Cloudflare account |
| `STAGING_IDENTITY_CLIENT_PRIVATE_JWK` | Private ES256 client-assertion signing key for the registered staging BFF |
| `STAGING_DATA_ENCRYPTION_KEY` | Random 32-byte base64url key for staging envelopes |
| `PRODUCTION_IDENTITY_CLIENT_PRIVATE_JWK` | Independently provisioned production BFF key |
| `PRODUCTION_DATA_ENCRYPTION_KEY` | Independently generated production envelope key |
| `OPENROUTER_API_KEY` | Platform-funded OpenRouter calls |
| `DEEPSEEK_API_KEY` | Optional platform-funded DeepSeek calls |
| `STAGING_SMOKE_API_KEY` | Dedicated capped staging acceptance account, not a personal credential |
| `STAGING_SECONDARY_API_KEY` | Separate synthetic staging tenant for ownership-isolation tests |

The S3 credentials already present in repository secrets are not injected into bash or the Worker: R2 access uses platform bindings. Private JWKs are never committed. Public client registration records live under `deploy/identity`.

Two explicitly synthetic staging principals were provisioned for automated acceptance, not presented as completed human Identity logins. Their API keys are in GitHub secrets and an operator-only ACL-protected local task file. Wallet funding still uses the ordinary Free grant and admission paths; no unlimited-balance bypass exists. The deployment smoke explicitly enables billed DeepSeek Flash calls through OpenRouter, workspace execution and quota saturation only against these dedicated test tenants. Browser/native login acceptance is a separate gate.

## Retention and recovery

- Conversation archives and current workspace checkpoints are user data; no blanket age-deletion lifecycle is applied.
- Opt-in diagnostics are in their own bucket. `deploy/r2-diagnostics-lifecycle.json` deletes them after seven days and aborts incomplete multipart uploads after one day. The staging rule is applied during provisioning and reasserted by delivery.
- Cloudflare native logs/traces have separate observability retention and sampling. They are not the billing ledger, and must not contain raw prompts, bash output, request bodies, tokens, codes or keys. Query-string redaction is enabled because login callbacks carry authorization codes.
- Schema migrations are forward-only and applied to the selected environment. Deploy does not delete databases, user buckets or session state.
- After a rollback, verify container protocol compatibility and session schema handling as well as Worker health. A healthy HTTP endpoint alone does not prove resumed workspaces or active runs recovered.

## Acceptance before promotion

Use `tests/e2e` and the concrete checklist in `docs/acceptance.md`. Required evidence includes real account login/logout/refresh, account isolation, SDK time and bash calls, streaming, live steering, pinned-prefix behavior, percentage compaction, archive/resume/R2 restoration, concurrent quota admission and model/resource ledger reconciliation. Absent credentials or skipped tests are not production acceptance.

Cloudflare references: [Containers deployment](https://developers.cloudflare.com/containers/guides/deploy/), [R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), [Workers tracing](https://developers.cloudflare.com/observability/traces/workers-tracing/).

## Build boundary learned from the first CI run

`cargo check --target wasm32-unknown-unknown` is not a substitute for the full `worker-build` binding pass. With wasm-bindgen 0.2.129, `strip=true` removes the externref table required for catch wrappers and the release binding generator fails. Keep `strip="debuginfo"`, which preserves those symbols; see [workers-rs issue 1014](https://github.com/cloudflare/workers-rs/issues/1014). Native checks and browser journeys passed the first CI run while this packaging boundary failed, so the Worker artifact remains an explicit release gate.

Worker-build 0.8.7's `build/worker/shim.mjs` also exports `../index.js`. Preserve the **entire `build` directory** when uploading/downloading the verified artifact, not only `build/worker`. CI runs a Wrangler dry-run bundle check after worker-build so transitive JavaScript/Wasm dependencies are validated before an image is pushed or a Worker is changed.

CI also runs the compiled Wasm inside workerd with actual D1 and Durable Objects, not a JavaScript rewrite of the harness. This exposed an important Fetch difference: workerd rejects `redirect: "error"` at Request construction. Provider requests use `manual` and reject non-2xx responses, so a redirect cannot forward the bearer credential. The fixture checks both successful tool continuation and rejection of a cross-host redirect. Built artifacts are retained even after an integration failure for inexpensive local diagnosis; failed CI artifacts remain ineligible for deployment.

## Request abuse controls

Native Workers Rate Limiting bindings protect ingress before database authentication, then bound per-account requests and mutations. Staging and production use distinct namespaces. Initial per-60-second limits are 2,400 requests per hashed ingress IP, 1,200 per authenticated account, and 120 account mutations. Responses include `429 request_rate_exceeded` and `Retry-After`. These are inexpensive, approximate per-Cloudflare-location abuse controls, **not** globally exact financial or concurrency admission; D1's atomic constraints remain authoritative for those. Normal management-plane operations are included in the bounded service surface rather than generating a recursive ledger event for every management/ledger query.

## Verified initial release readback — 2026-10-24

Read-only Cloudflare API inspection at 06:22–06:24 UTC verified both **100% serving
versions**, rather than relying only on local Wrangler configuration. Their
version-specific bindings carry `BUILD_ID=8caff37333cf148a62c804e75cc9189203e8f167`.
The serving deployment stayed unchanged across each readback.

| Realm | Worker version | D1 database | Session namespace | AuthSession namespace |
| --- | --- | --- | --- | --- |
| Production | `532518a8-a04d-41e6-8453-8426c3717eda` | `4b7789d6-538f-40d1-a658-138d1688214c` | `6ed66cca67e448879b33379b7d51cbc2` | `326d03a6f9e24ff1b338965acbea26ec` |
| Staging | `d08b2222-db22-4001-9cf0-161a96bd20f6` | `f52d24b2-90eb-4156-8048-33c1da11b181` | `00b9db0fcc03436eb146b61fbc7811d8` | `3a97c96b34ad4554a19b4ea675c0c8d5` |

The exact scripts are `moesegfault-agents-production` and
`moesegfault-agents-staging`. Production's Identity issuer, client IDs,
callback/dashboard origins and Billing origin match its public configuration;
staging uses its separate `-staging` registrations and origins. Billing mode is
`live` in production and `test` in staging. Secret binding presence was checked
by name only; secret values were neither retrieved nor compared.

The six bound buckets follow
`moesegfault-agents-{workspaces,conversations,diagnostics}-{production,staging}`.
All six have managed public access disabled and zero custom domains. Both
diagnostics buckets have the enabled seven-day object deletion rule and one-day
incomplete multipart abort rule. No user object contents or session records were
read during this audit.

The active Worker resource and script settings agree: persisted invocation logs
are enabled at sampling `1`, persisted traces at `0.1`, query-string redaction is
on, Logpush is off, and there are no tail consumers. These are verified capture
settings, not a claim that every request is trace-sampled. The sanitized operator
receipt is `.cache/deployment-runtime-audit-safe.json`; it contains only public
resource references, fixed public settings and secret names.

Container App metadata independently matches those Session namespaces:
production App `a0334311-659f-45d3-92a0-16cc378d14c5`, active version `1` at
100% with maximum 20 instances; staging App
`a03bce76-eb9d-4db6-a9a1-e486fab9fe60`, active version `7` at 100% with maximum
5 instances. Both App and active Version configurations reference the exact
`magents-workspace:8caff37333cf148a62c804e75cc9189203e8f167` commit tag.
**The App/Version APIs did not expose a resolved image SHA256 digest.** This audit
therefore verifies the configured tag, not byte-identical resolved images; neither
the App version nor deployment configuration ID is a digest. Registry credential
creation was outside this read-only audit. The sanitized image metadata receipt
is `.cache/deployment-image-audit-safe.json`.

Separate publication-time evidence is available in the official deployment logs:
the final Docker registry push in both [staging 40067574002](https://github.com/kleedaisuki/moesegfault-agents/actions/runs/40067574002)
and [production 40068971874](https://github.com/kleedaisuki/moesegfault-agents/actions/runs/40068971874)
reports the same `8caff37333cf148a62c804e75cc9189203e8f167` tag with manifest digest
`sha256:58feb5ef6d58bce367f44cc6e388d3cd7dcb1a8a5a2ab5be4c85fe256bb4d3e0`.
This is the image publication digest, not the Buildx helper-image digest or an
Actions download checksum; it does not add a resolved-digest field to the App API.

## Maintained deployment-tool security

The deployment/test Node toolchain pins Miniflare's Undici to patched `7.30.1`
without changing Wrangler `4.152.0` or Miniflare `5.20261019.2-beta`. A fresh audit
reported zero vulnerabilities, and the published Rust/Wasm artifact still passed
all sixteen HTTP/transport cases under the patched toolchain. Targeted tooling CI
also runs `npm audit --audit-level=high`. These are operator development dependencies;
the deployed Rust services and distributed Rust CLI archives do not run Undici.
The immutable `v0.1.0` implementation tag is not moved to rewrite build history.

## Native-signer server promotion

The server-only security update at
`a2059d550c8b0651df740428554e93fcb2bf04dd` supersedes the initial serving build
above. Full [CI 40076378439](https://github.com/kleedaisuki/moesegfault-agents/actions/runs/40076378439)
passed before [staging 40076671584](https://github.com/kleedaisuki/moesegfault-agents/actions/runs/40076671584)
and then [production 40077421671](https://github.com/kleedaisuki/moesegfault-agents/actions/runs/40077421671)
were promoted from its exact artifacts. Staging's fourteen deployed SDK cases
passed; both production host health responses reported the exact new commit.
Production Wrangler reported Worker version `fec10e58-928d-453e-81a3-72d065f46bb6`.

The existing client registrations and signing/envelope keys were retained. The
change isolates private ES256 arithmetic in native Web Crypto, with no software
fallback, and does not alter the data schema or container daemon. Both deployment
logs report the new commit's container tag with the unchanged publication digest
`sha256:58feb5ef6d58bce367f44cc6e388d3cd7dcb1a8a5a2ab5be4c85fe256bb4d3e0`.
This remains publication evidence, not a resolved-digest field in the App API.
The independently verified CLI `v0.1.0` tag and four public assets were not moved
or replaced. See [acceptance](acceptance.md) and [Identity](identity-billing.md)
for the real owned-account BFF regressions after this promotion.

## v0.2.0 production readback

Runtime `265e0ea8bd557d540077afced3bb20b735bbfdfc` passed full CI 40100503604
and staging 40100946077 before production 40102985955. Attempt 1 applied 0010
and uploaded the Worker, but failed at Cloudflare's Container application update;
the same-run attempt 2 reconciled the unchanged declaration and passed all steps.
Production has no pending D1 migrations. No reverse migration or user-data reset
was used; migration 0010 preserves legacy credential identity and encryption.

The final secret-reasserted serving Worker is
`d198f098-1278-44f8-a2dc-90d62de3a9bc` at 100%, not the intermediate code-upload
version. Both production host health responses report `265e0ea`. The production
Container App is version 3 at 100% with maximum 20 instances; staging App version
12 uses the same accepted commit tag. Their registry publication digest is
`sha256:9114bc4855b4227dd5f2116cbde291c8cc874b184d49e7634bc1c97336bce206`.
Namespace, bucket and identity registrations remain environment-paired.

Subscribe/Billing production promotion 40102195561 preceded Agents. The
[cross-service receipt](https://github.com/kleedaisuki/moesegfault-subscriptions/blob/af4060467997cc57eb68b2910b9b19e0a807480a/docs/deployment/production.md#completed-production-release-receipt)
records the authoritative bindings/versions and actual production return journey.
CLI `v0.2.0` is the immutable `265e0ea` tag with four verified public Linux/Windows
assets; production export acceptance includes the original v0.1 user snapshot.

## v0.3 configured production readiness (2026-10-27)

This is prepared configuration, **not a production deployment or authorization**.
The production target now explicitly selects all six hosted runtimes. A target
with no `HOSTED_TOOL_RUNTIMES` still selects none: enabling new services is never
an implicit fallback for an old configuration. Staging's explicit finite feature
overrides remain staging-only.

`configuredDeploymentRuntime` is the single resolution boundary used by rendering,
CI provenance and credential preflight. In particular, `configured` means the
selected target's actual vars, not an empty runtime list. The common renderer
materializes reviewed capabilities, native Loader and Seedream profile for either
realm. Re-rendering retains an identical Loader allocation tariff rather than
appending duplicates; conflicting values fail before deployment. No provider call
is used to validate configuration.

The production Vectorize binding names
`moesegfault-agents-file-search-production-v1`, with namespace `agents-production`,
1024-dimensional BGE-M3 and the reviewed byte/dimension allocation rates. It may
not point to staging's index or namespace. Existing production D1/R2 identities,
model registry/default route, model rates, core resource rates and price version
are unchanged. Added resource units do not rewrite old observation prices. The
1g/4g executor classes retain their existing SKUs and both reference the actual
verified daemon image source, separately from the assembly SHA. FileIngest's
existing additive migration/binding is retained.

### Read-only live prerequisites

At **2026-10-27 04:55:44 UTC**, existing Wrangler authentication was used only for
`secret list --env production --format json` and `vectorize list --json`:

| Check | Actual finding | Required action after root release clearance |
| --- | --- | --- |
| Production secret names | `DATA_ENCRYPTION_KEY`, `IDENTITY_CLIENT_PRIVATE_JWK`, `OPENROUTER_API_KEY`; no `DEEPSEEK_API_KEY` | The protected deployment preparation installs the approved GitHub key before full Worker promotion. Do not rotate or overwrite existing envelope/signing keys. |
| Vectorize index names | Only `moesegfault-agents-file-search-staging-v1` | Create `moesegfault-agents-file-search-production-v1`, dimensions 1024, cosine metric; verify the exact binding/profile pair. Never reuse or rename the staged index. |

No secrets/OAuth values, model requests, index creation, secret writes, D1 mutation,
Worker deployment or production activation were performed by this readiness work.
The safe receipt is `.temp/readiness/production-inventory.json` in the configuration
worktree; these durable facts do not depend on retaining that temporary file.

The ordinary deployment still requires completed normal incremental CI and the
root's explicit production release decision. Credential preflight now checks the
resolved selected services for both realms before infrastructure changes. The standard protected deployment now prepares the missing production
dependencies before the full Worker changes, closing the former missing-key
window. The later environment-paired bulk sync remains an authoritative reassertion.
Staging success does not prove production resource or secret presence.

Focused configuration verification ran only three new rendering contracts and
one new workflow/credential/provenance contract, plus the single affected workflow
assertion updated for the common resolver. They passed without a Rust build or
paid/remote model call; no old deployment suite or accepted runtime journey ran.

### Protected dependency preparation before full rollout

`prepare-deployment-dependencies.mjs` runs only in the existing `Deploy` workflow
`deploy` job for **production only**, after exact artifact provenance, environment credential checks and
the paid-rerun guard, but before container publication, D1 migrations or full
Worker deployment. The job still uses its selected protected GitHub environment;
this script does not authorize a release. Staging keeps its already-accepted
provisioning/secret flow and is not given a new metadata permission or write requirement.

It uses the same reviewed configured/overridden feature plan as deployment. For
selected FileSearch it checks the fixed realm-specific Vectorize V2 index through
the [official Cloudflare API](https://developers.cloudflare.com/api/resources/vectorize/subresources/indexes/methods/create/).
Only an authenticated JSON HTTP 404 allows creating the absent 1024/cosine index,
then exact readback is required. A mismatched existing index, denied request,
malformed response or ambiguous create stops the job. It never deletes, recreates
or modifies an existing index. A retry observes the exact existing resource first.

When the selected route needs DeepSeek, the script first verifies the existing
serving Worker, then sends only `DEEPSEEK_API_KEY` via Wrangler secret-put stdin.
It neither reads nor copies staging keys, nor sends identity/encryption/OpenRouter
credentials to that command. Repository/environment GitHub secret resolution
supplies the approved value; no production-specific duplicate is required when
the repository value is intentionally approved. Missing keys fail before any
preparation mutation. No provider inference or credential-value readback occurs.

The retained `dependency-preparation.json` records stage, exact resource, method,
HTTP status, request ID, response bytes/hash, Cloudflare error codes and bounded
redacted diagnostics. Metadata is captured before parsing; transport ambiguity is
not reported as successful creation. CLI key material is never in arguments or
ordinary logs, and known secret values are redacted before diagnostic truncation.
Five new offline Fake-CF/command/workflow contracts cover existing/create/readback,
non-404 rejection, configuration mismatch, legacy no-op, stdin-only scope and
pre-upload ordering. They passed without a Worker build or actual production write.

### Authorized manual inspection / recovery commands

The following are **manual inspection/recovery instructions, not commands executed by this change**.
Ordinary delivery uses the automatic protected preparation above. For manual recovery,
wait for the root's production clearance and use the production credential it
approves. A staging key's presence does not authorize copying it or establish a
production credential. The runtime preflight reads the GitHub environment's
`DEEPSEEK_API_KEY` and fails before migrations, container publication or Worker
rollout if selected search has no key.

1. Inventory by exact name again before writing; create only the absent index:

   ```sh
   npx wrangler vectorize get moesegfault-agents-file-search-production-v1 --json
   npx wrangler vectorize create moesegfault-agents-file-search-production-v1 --dimensions 1024 --metric cosine
   npx wrangler vectorize get moesegfault-agents-file-search-production-v1 --json
   ```

   An existing index with a different dimension or metric is a stop/review condition,
   not permission to delete/recreate it. Do not modify the staged index.

2. Provision the same approved production value through a non-logged secret-manager
   stdin/interactive integration into both the GitHub **production environment** and
   the already-serving production Worker, before full rollout:

   ```sh
   gh secret set DEEPSEEK_API_KEY --env production
   npx wrangler secret put DEEPSEEK_API_KEY --env production --config wrangler.jsonc
   npx wrangler secret list --env production --config wrangler.jsonc --format json
   ```

   The first two commands accept the secret through their protected input; do not
   use command-line arguments, shell history, diagnostic artifacts or chat for its
   value. Read back secret **names**, never values. Keep existing production
   identity/encryption credentials untouched. Do not use the bulk-sync helper with
   partially populated identity/encryption inputs just to add this one secret.

3. After readback, let the existing normal artifact/provenance and protected
   production-environment workflow perform the approved full deployment. Check its
   serving build/component identities; resource existence alone is not acceptance.

### Non-billable production DeepSeek credential gate

The approved repository key may differ from the already-tested staging environment
key. Before any Cloudflare request or mutation, the production dependency step
therefore checks that value against DeepSeek's official authenticated
[`GET /models`](https://api-docs.deepseek.com/api/list-models/), using its documented
[Bearer authentication](https://api-docs.deepseek.com/api/deepseek-api/).
This is metadata inspection, not inference or account/balance inspection.

The endpoint and method are fixed, redirects are manual, the deadline is 15 seconds
and response buffering is bounded to 256 KiB. HTTP 200 with strict UTF-8 JSON and a
nonempty model list is required. Canonical model identifiers are not compared to
agent aliases; the check does not pretend to validate every route, paid balance
or generation capability. A failure stops before index creation, secret writes,
migrations or full Worker rollout. There is no automatic retry or model call.

Only status, request ID, elapsed time, received bytes, a complete-body hash and a
fixed error code are retained. Partial/oversized bodies have no fabricated complete
hash. Key values, catalog contents, prompts and account/balance data are not logged.
The new gate is independently injectable in the already-accepted CF dependency
contracts; those five contracts were not replayed. Four new offline metadata and
ordering contracts passed for authenticated 200/unknown canonical identifiers,
401/redirect/malformed JSON and UTF-8/empty lists, body/time bounds, and the absence
of any Cloudflare access after a rejected key. No real production credential
request, provider inference or production mutation was made for this change.

## Protected production preparation: exact authentication boundary

The first authorized standard production run `40464754760`, immutable source
`6bb7e90f9c8b048f18c1d0152c777ac542551448` / normal CI `40463892529`, stopped
at dependency preparation before any production mutation or code rollout.

| Read-only preparation boundary | Actual result |
| --- | --- |
| Official nonbillable DeepSeek `GET /models` with the new production-selected key | HTTP 200, valid nonempty model list, 464 ms, 802 bytes; response SHA256 `b4a502059eb2dafad6380e0a57b2debf31219ae859cba9f0e019d48ae473be2f`; no inference, balance inspection or credential value logging |
| Cloudflare existing Worker settings with the deployment token | HTTP 200, 309 ms, 7,466 bytes; request/ray `a50fd76b68adb84e-LAX` |
| Cloudflare isolated production Vectorize index metadata with that same token | HTTP 403, error 10000 `Authentication error`, 119 ms, 206 bytes; request/ray `a50fd76d2de8b84e-LAX`; response SHA256 `44300b92a98f1236205d3110c9cbf50911110e2996ca2a0f692766afb7fd8013` |

This separates a valid DeepSeek credential and working Worker-settings access
from missing Vectorize access; it is not a blanket provider/application failure.
No index creation, DeepSeek secret pre-put, D1 migration, full Worker deployment,
model invocation, container acceptance or public release occurred. Existing
Identity, Data and OpenRouter credentials were not changed. The failure and
all successful earlier read-only observations are preserved together in the
uploaded `dependency-preparation.json`, not reduced to a generic error message.

The remedy is to retain existing deployment-token permissions and add the
required Vectorize Read/Edit access for the intended account, updating the
appropriate GitHub `CLOUDFLARE_API_TOKEN` secret without sharing its value in chat.
Do not bypass the protected workflow using a more privileged local OAuth token,
perform a local production mutation, or blindly rerun the failed job. A subsequent
single standard run requires explicit root authorization after the credential
configuration change is confirmed. The old production source stays authoritative
until a later deployment actually succeeds.

## Authorized retry and production control-plane closure

After the user confirmed the deployment-token permission update, root authorized
one retry of **only the failed job in the same run `40464754760`**, attempt 2.
The immutable source and artifacts remained `6bb7e90` / normal `40463892529`;
there was no rebuild, paid provider smoke, user-data acceptance, tag or release
operation in that retry. Attempt 1 remains a separately retained failure.

Attempt 2 completed successfully. Its exact artifact is `12717050101` (not the
older failed-attempt artifact `12715732692`). The receipt proves official
nonbillable DeepSeek model metadata HTTP 200 in 561 ms, 802 bytes; existing Worker
settings HTTP 200; isolated production Vectorize lookup HTTP 404, create HTTP 201,
and 1024-dimensional cosine configuration readback HTTP 200. The DeepSeek secret
was prepared before the full Worker rollout. Preparation writes only that approved
secret; regular deployment subsequently uses the existing environment-paired
secret synchronization. Secret-value equality is not inferred from name-only
reads, and no secret value was read or printed by the operator.

Public production `/healthz` returned HTTP 200 with exact Worker build
`6bb7e90f9c8b048f18c1d0152c777ac542551448`. Control-plane readback distinguishes
upload version `ebd68243-6382-4da3-ab91-88f96862a48d` from the actual post-secret-sync
serving version **`907e57a5-6d58-4ed9-941f-c6e8f1a5d59d`**, which receives 100% of
traffic in deployment `33ea9d17-6192-4b3e-8580-c296edd345d1`.

The serving version exposes the expected full six runtime flags, native
`PROGRAM_LOADER`, Rust `FILE_INGEST` binding, production-only namespace
`agents-production` and isolated index
`moesegfault-agents-file-search-production-v1` (1024 dimensions, cosine).
Read-only D1 migration-name inventory contains all 30 additive migrations through
`0030_document_conversion_diagnostics.sql`. Name-only secret inventory contains
`DATA_ENCRYPTION_KEY`, `IDENTITY_CLIENT_PRIVATE_JWK`, `OPENROUTER_API_KEY` and the
new `DEEPSEEK_API_KEY`. No Identity service logic or user-data read/write was
performed by this control-plane operator. Legacy production data compatibility
and public main/tag/release remain separate root-authorized gates; a successful
rollout alone is not relabelled as those acceptances.

Actual component identities remain Worker `6bb7e90`, daemon `3539c1c` and dashboard
`1b7f2cd`. Native Linux/Windows archives retain their original `bb18283` build
metadata, validated by native fingerprint rather than rewritten to the later
assembly or documentation SHA. Full typed preparation/provenance, serving-version
bindings, traffic, migration-name and secret-name-only receipts are retained in
`.temp/features-staging/prod-40464754760-attempt2/`; the permanent facts above do
not depend on keeping transient collector processes alive.

### v0.3.0 public closure

The separate root production preservation gate subsequently passed using the
actual v0.3 Windows binary: the original twelve messages, 378-byte archive and
known-file bytes survived unchanged, with no new model/container events. See
[the production acceptance](identity-billing.md#public-v030-production-preservation-acceptance).
PR #9 merged normally and immutable `v0.3.0` points to
`b54d91fc2721bb15560f3d40154f7c23e17cf8de`.

The release was published at 2026-10-27 07:57:19 UTC. Native promotion run
`40470023926` uploaded the four verified package/sidecar assets from producer
`bb18283` without rebuilding. The public release event `40470263539` then verified
those existing bytes, uploaded zero assets and skipped native build jobs. A
workflow-only draft-read permission repair is on main; no tag or prebuilt binary
was rewritten. [Final release audit](v0.3-release-audit.md) records each completed
requirement and the exact source/acceptance boundaries.
