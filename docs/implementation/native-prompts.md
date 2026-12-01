# Native prompt renderer compatibility

The original dependency is **MiniJinja 3.0.3 with default features disabled** and
only `builtins`, `serde`, and `fuel` enabled. This matters: macros, call blocks,
loop controls, JSON filters and multi-template support are not implicitly part of
the accepted configuration. The original renderer uses strict undefined values,
100,000 VM fuel units, a 256 KiB source/output bound per text, and maps parse errors
to `503 prompt_registry_invalid`, execution errors to
`400 invalid_prompt_variables`.

## Differential evidence

`tests/worker-typescript/reference/prompts.rs` is a compiled Rust reference adapter
using the exact dependency features and the original bounded-output procedure.
It does not use the TypeScript implementation to generate expected answers.
`tests/fixtures/prompts-minijinja.json` records its 40 inputs and outputs.
`tests/worker-typescript/prompts.test.mjs` runs those same templates through the
production `resolvePrompt` in actual native workerd, including status/error codes.
It requires no Rust toolchain at test runtime.

The initial native implementation matched 26 of 40 cases. After repairing the
concrete differences, **40 of 40 cases match** (41 Node test results including the
parent). The corpus covers:

| Boundary | Examples |
| --- | --- |
| Strict undefined | output, condition, `defined`/`undefined`, `default`, missing receiver versus missing member |
| Builtins | ascending/descending `range`, invalid step, keyword `dict`, `namespace` accumulation, shadowed builtin names |
| Language feature flags | disabled macro/call syntax, parser versus execution error classification |
| Blocks | ordinary and stripped whitespace, loops, filter blocks, captured set blocks |
| Rendering | `True`/`False`/`None`, Python-style string/sequence/map display, deterministic map iteration |
| Unicode | literal content, case conversion, scalar-value length rather than UTF-16 code-unit length |
| Filters | default, numeric/case-insensitive sort, trim/replace, select/map/join, HTML escaping including slash |

This is a bounded compatibility result for the exercised original contract, not a
proof that every possible expression in two independently implemented languages
is equivalent. The existing end-to-end Prompt journey separately covers typed
image/text variables, owner isolation, immutable version selection, explicit
instructions, exact-key replay and cold replay after registry removal.

## Native adapter design

The dependency is pinned to `@huggingface/jinja` **0.5.13**. Its parser and expression
VM remain intact. `PromptInterpreter` adapts block formatting through the pinned
runtime's block hook so that MiniJinja's collection/boolean/null formatting and
incremental UTF-8 output bounds apply consistently to nested blocks. That internal
hook is intentionally covered by the workerd corpus and must be revalidated when
updating the dependency.

Maps are ordered with the shared Unicode scalar/UTF-8-compatible JSON comparator.
The strict receiver rule is narrower than blanket rejection: an absent bare value
can pass through `default` or `is defined`, but dereferencing an absent receiver
still fails. Variable data remains literal; it is never rendered as a second
source template.

Fuel and output bounds remain executable limits, not claims of identical VM
instruction accounting. The production renderer does not depend on the Rust
reference adapter or archived backend.

## Reproducing reference generation

Create a disposable Cargo package under `.temp/prompts-reference` with:

```toml
[package]
name = "prompts-reference"
version = "0.0.0"
edition = "2024"
[workspace]
[dependencies]
minijinja = { version = "=3.0.3", default-features = false, features = ["builtins", "serde", "fuel"] }
serde_json = { version = "=1.0.154", features = ["arbitrary_precision"] }
```

Copy the reference `.rs` file to that package's `src/main.rs`. Build with the
installed stable toolchain, then pipe a JSON array of `{id,source,values}` cases
to its binary. Its output is the committed fixture shape, with an independently
computed `expected` outcome per case. The native comparison command is:

```sh
node --test tests/worker-typescript/prompts.test.mjs
```
