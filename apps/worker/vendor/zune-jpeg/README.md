# Standalone JPEG pixel codec

`jpeg-decoder.wasm` contains only the upstream `zune-jpeg` 0.5.15 decoder,
`zune-core` 0.5.3, and `src/lib.rs`'s allocation/pixel ABI. These versions match
the archived application's Cargo.lock. It contains no archived Worker code,
HTTP routes, storage, provider, or billing implementation. The TypeScript Worker
owns all application behavior and instantiates this precompiled, import-free module.

The ABI returns the original image-rs JPEG channel choice (Luma/LumaA/RGB/RGBA;
other input color spaces convert to RGB), using Zune's non-strict mode. Input,
decoded output, and dimensions use the media transport's existing 16 MiB and
8192-pixel bounds. TypeScript copies pixels before freeing both allocations.
Decoding is synchronous; a shared instance cannot have overlapping calls within
one isolate. A trapped instance is discarded.

Rebuild with a Rust 1.99.1 installation:

```sh
python3 scripts/build-jpeg-codec.py --rust-root /path/to/rust-1.99.1-sysroot
python3 scripts/build-jpeg-codec.py --check
node --test tests/worker-typescript/media.test.mjs
```

The builder downloads the checksum-pinned official WebAssembly standard library
into project-local `.temp`, never installs or changes a global toolchain, uses
locked crate checksums, and records source/lockfile/artifact hashes. Runtime and
normal Worker builds need neither Cargo nor this script. Upstream licenses are
included alongside the dependency.
