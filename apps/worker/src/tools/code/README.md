# Native Code Interpreter

The TypeScript harness uses the unchanged workspace-daemon HTTP contract. It
never evaluates Python inside the Worker or makes a second model request to a
code service. Local runtimes reuse the source Session's container and funded
`ComputeLease`; separately owned workspace-daemon executors use their own pinned
credential, capability profile, boot identity and cleanup hold.

## Persistent authority

`code_contexts` retains the existing D1 allocation schema. Public IDs are real
kernel `cntr_` identities, published only after preparation succeeds. A source
allocation counts against retained context capacity even if its harness session
is archived. Guest sessions route an owned CID back to its source actor; they do
not create another physical VM or copy a fictitious Python heap. A new use funds
the complete twenty-minute idle horizon before extending the context clock.

The per-call chunked journal persists dispatch before POST, exact terminal
outcome before publication, each accepted Space file before spool acknowledgement,
and the final tool result. A missing accepted daemon result or changed boot never
causes a new Python POST. On migration, the original `code-resources.v1` registry
supplies frozen executor authority, network policy and cleanup pricing. Public
hosted item IDs and daemon request identities use the original execution-key
construction. Existing local/external dispatch journals fence accepted legacy
calls; their original request hashes are checked before result observation, and
a missing accepted result stays unknown rather than becoming a new execution. Cancellation calls the original supervisor operation,
not a replacement context. Known final results remain replayable after context
expiry, including borrowed-call results.

Artifacts use `hosted-code-artifact:{container_id}:{artifact_id}` immutable
publication identities. Existing published bytes are reused without downloading
or PUTting the same version again. Deliberately deleted publications remain
deleted. Checksums and lengths are verified before Space accepts bytes, and the
supervisor spool is acknowledged only afterward. A pending-publication fence
prevents physical container release from discarding unpublished output.

Native code phase/event spelling and the 120-second cell timeout follow the old
Worker contract. Catalog D1 requests use actual row metadata through
`meteredDatabase`; accounting journal queries bypass that wrapper.

## Acceptance

- `node --test tests/worker-typescript/code.test.mjs`: full D1 migrations, SQLite
  actor storage and R2 with a deterministic supervisor boundary. Covers prepare,
  dispatch/result replay, immutable artifact publication/acknowledgement, owned
  CID borrowing, cached results after expiry, and seeded legacy dispatch recovery
  (known result observed without POST; missing accepted result never replayed).
- `python3 scripts/code-native-acceptance.py --build`: builds the product daemon
  image and runs the native public HTTP flow against isolated real Jupyter.
  `--image IMAGE` reuses an existing daemon image without another Rust build.
- `MAGENTS_CODE_EXECUTOR_ORIGIN=... MAGENTS_CODE_EXECUTOR_TOKEN=... node --test
  tests/worker-typescript/code-real.test.mjs` accepts an already isolated daemon.
  It is intentionally opt-in when no daemon endpoint is supplied.

The real journey creates an agent through the native API, uploads an input,
blocks import to verify the live deletion interlock, proves the actual kernel's
copy is read-only, then runs Python to create
CSV content and a persistent variable, downloads the published CSV through Files,
replays the original Responses idempotency key, closes the source harness, borrows
its real heap from a new response to compute 43, deletes the CID, and confirms
that the published CSV survives. The accepted run used four model calls, exactly
two Python POSTs, one prepared kernel and one artifact download; unchanged
artifacts reused the original Space file. The model is a local deterministic
fixture; the interpreter, file bytes, accounting, actor storage and native Worker
are real. The daemon container enforces a real 1 GiB cgroup memory limit.

## Workspace operation ownership

Code preparation, execution, artifact publication and retirement share the actor's
physical-operation gate with Bash and Workspace snapshot/restore/release. An
opaque active scope permits deliberate internal reentry, never an unrelated
concurrent call. A guest does not hold its own workspace gate while waiting for
a borrowed source actor, avoiding cross-actor lock cycles. Source execution owns
the source gate until the exact outcome and artifacts are durable.

Cancellation deliberately bypasses both the Session request queue and physical
gate. A borrowed cancellation persists the original supervisor identity at its
source, wakes an active controller and DELETEs that exact cell. It does not boot
a stopped managed container. A cancellation that arrives before queued execution
also prevents a later POST, while already accepted work drains its known outcome.

Set `MAGENTS_CODE_LARGE_ARTIFACT=1` on the real acceptance command to include an
exact 16 MiB artifact and verify downloaded SHA-256. Set `MAGENTS_CODE_CANCEL=1`
to cancel a borrowed real sleeping Python cell through public Responses; the
source DELETE must arrive within five seconds rather than wait for the cell's
thirty-second sleep.

`MAGENTS_GATE_DAEMON_IMAGE=IMAGE node --test tests/worker-typescript/code-workspace-gate.test.mjs`
bundles the real Code and Workspace implementations together. With actual Python
holding the daemon, concurrent Bash emits no POST during the first 100 ms, then
submits only after the Python response/publication finishes. The accepted run
returned 200 for both operations, deleted the context and released the workspace
with no pending resource observations. This exercises the shared authority map,
not two separately bundled copies of the gate.
