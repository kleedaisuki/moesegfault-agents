# Rust compatibility reference

The archived Worker and CLI source is in `crates/`, together with the Rust
domain and authentication crates. Their vendored dependencies are in
`third_party/`. The root Cargo workspace owns their lockfile as well as the
unchanged Rust Linux workspace daemon.

The [C# Native AOT CLI](../apps/magents/README.md) and
[TypeScript Worker](../docs/rewrite-worker.md) do not invoke this implementation.
Keep the Rust reference buildable for differential testing and release
recovery. Rebuilding it does not make all native-only active state readable
by Rust; see the [migration and rollback boundary](../docs/rewrite-compatibility.md).
From the project root:

```sh
cargo test --locked -p magents
cargo install --locked worker-build --version 0.8.7
npm run build:worker:legacy
```

Published v0.3.0 archives and release tags retain their original Rust binaries.
Use a new release tag for a later Native AOT promotion rather than replacing
those assets.
