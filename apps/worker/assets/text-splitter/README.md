# Text-splitter algorithm provenance

`src/tokenizer/chunks.ts` ports text-splitter 0.33.1's text semantic-level,
capacity-probe, binary chunk selection, and overlap algorithms. The native
TypeScript implementation uses `Intl.Segmenter` and the existing DeepSeek plain
BPE profile instead of ICU4X and the Rust tokenizer crate.

Upstream: https://github.com/benbrandt/text-splitter
Version: 0.33.1; license: MIT, original notice retained in `LICENSE.txt`.

`tests/fixtures/deepseek-chunks.json` was produced by the original Rust crate
with the same tokenizer, size/overlap and `with_trim(false)` settings. The actual
workerd test compares full text and UTF-8 ranges, not merely chunk counts.
