# Pinned tokenizer assets

`v4.json.gz` and `v41.json.gz` are byte-identical reference copies of the previously
managed DeepSeek assets, pinned by `manifest.json`. The product imports only the
shared derived `plain.json.gz`: both source vocabularies are identical after
removing added tokens. `tokenizer_assets.py` verifies source hashes, proves that
identity, and generates the gzip plus immutable profile token metadata. The
Worker decompresses through native `DecompressionStream`, verifies the derived
SHA-256, and constructs one shared warm upstream BPE engine. It performs no
request-time asset fetch or profile vocabulary reload.

`v4.md`, `v41.md`, and `LICENSE` retain upstream provenance and notices. Prompt
rendering is ported from DeepSeek recipe revision
`935817c66f5d6e64838f419692545f06787e485f` (MIT); `LICENSE-RECIPE` retains its notice.
The reference source remains under `legacy/third_party/deepseek-recipe` only for
differential verification. The product's frozen standalone tokenizer engine is
`apps/worker/vendor/tokenizers`, Apache-2.0 `tokenizers-wasm@1.0.0-rc.3`.
