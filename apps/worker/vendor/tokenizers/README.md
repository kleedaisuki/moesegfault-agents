# Frozen upstream BPE dependency

This directory vendors `tokenizers-wasm@1.0.0-rc.3` from Hugging Face under
Apache-2.0. `manifest.json` records the source tag, npm tarball integrity and exact
SHA-256/size of the upstream WASM, unmodified minimal JavaScript glue and types.
The license is from the same upstream tag. No local engine rebuild is required.

The TypeScript Worker imports `tokenizers_wasm_bg.wasm` as Cloudflare CompiledWasm
and initializes the minimal glue with `initSync({ module })`. The upstream browser
entry point instead automatically fetches its WASM URL, so it is intentionally
not used. This is a standalone third-party tokenizer, not the legacy Rust Worker
or a fallback to its application logic. Rendering, context policy, persistence,
provider controls and request handling remain TypeScript.

The selected engine reduced warm 110K-prompt counting from 571 ms to 18 ms and a
512-chunk unique-text retrieval prefix from 17.970 s to 1.383 s in local workerd.
Cold initialization increased from about 566 ms to 2.4–2.5 s. The module is
1,936,660 bytes (757,810 gzip). See `docs/implementation/typescript-tokenizer.md`
for exact semantic fixtures, workload measurements and memory qualifications.

To audit the frozen package, fetch the npm tarball for exactly this version,
verify `npm_integrity`, and compare the three engine files with this manifest.
Do not substitute an npm latest build or enable added-token matching: the Worker
uses a derived plain vocabulary and separately checks profile special tokens.
