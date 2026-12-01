# Native custom-tool Lark validation

`apps/worker/src/grammar.ts` compiles the byte-language validation part of the
vendored LLGuidance 1.9.1 Lark frontend into a native TypeScript Earley recognizer.
It does not run a model, repair rejected input, or invoke the archived Rust
backend. `compileLark(definition).accepts(input)` is the admission/completed-input
interface used by the custom-tool codec.

The recognizer accepts context-free recursion and left recursion, EBNF grouping,
optional/repeated/bounded forms (including GBNF `{n,m}` notation), Unicode string
and character-range terminals, regular expressions and supported flags, common
terminal imports, aliases, capture annotations, and scoped nested `%lark` grammars.
Terminal language intersection/complement use a bounded native predicate path;
ordinary terminals use RE2JS's linear-time engine. `%regex` substring languages
use a suffix automaton over character, word-class, or explicitly supplied chunks.

## Lexer compatibility is part of the language

A generic CFG recognizer that explores every regex prefix accepts inputs rejected
by the original service. LLGuidance uses maximal contextual lexemes: for example,
`start: /a+/ "a"` rejects `aa`, while `start: "a"+ "a"` accepts it. Terminal
matches compete across the current Earley closure, including nested grammars.
Ignored lexemes are allowed between terminals, not automatically before or after
the complete input. `allow_initial_skip` applies at the root; `ignore_once` limits
skip consumption before the next real lexeme. The implementation preserves these
observed distinctions instead of substituting a generic Lark lexer configuration.

The original limits are retained at the relevant native boundaries: 64 KiB input
and definition, 8,192 grammar nodes, 256 states per row, and 200,000 total
recognition/predicate work items. Bounded repetitions use shared binary expansion
rather than allocating a production proportional to the numeric bound.

## Actual differential evidence

`tests/fixtures/lark-conformance.json` contains **103 grammars and 402 input
strings** evaluated against the checked-in LLGuidance source with the exact
`custom_tool_formats.rs` parser limits. The reference driver compiles using
`GrammarInit::Serialized(TopLevelGrammar::from_lark(...)).to_cgrammar(...)`, rejects
special-token/max-token/stop/temperature generation directives as the original
custom-tool admission does, applies each UTF-8 byte through `Parser::apply_token`,
and checks acceptance, exact retained bytes, and an empty forced-byte suffix.

`node --test tests/worker-typescript/grammar.test.mjs` bundles only the native
validator and runs it in actual workerd. All reference results match, including
invalid grammar admission. A complete 64-KiB ordinary regex lexeme takes **15 ms**
in the measured local workerd run. The same 64-KiB workload takes **23 ms**
with an intersection terminal and **2 ms** with a complement inside literal
prefix/suffix. This is a current measurement, not a forecast.

## Embedded schema and parametric languages

Embedded `%json` constructs compile into typed CFG productions, not an
unconstrained JSON parse followed by schema validation. This preserves the source
language's property-definition order, required/optional properties, nested array
and object constants, recursive local references, contextual whitespace, and
lexical differences between integers and floating-point values. Supported schema
combinators and lexical options include `allOf`, `anyOf`, opted-in `oneOf`,
`patternProperties`, `multipleOf`, and `x-guidance` separators/escape controls.
Supplementary schema checks apply only after a grammar match; custom separators
are projected to ordinary JSON for those checks, without modifying the matched
input or replacing grammar constraints.

Numeric spelling is observable behavior. For example, a `multipleOf: 0.25`
grammar accepts `0.50` but rejects `0.5`; a numeric `const: 1.20` accepts `1.2`,
not the source literal `1.20`. Constants follow the source compiler's f64-bound
conversion and signed-i64 saturation, rather than JavaScript's source-number
serialization. Known-property order is retained even for integer-looking object
keys. Escaped additional-property keys and duplicate additional keys follow the
original lexical/counting behavior rather than normalized JavaScript object
semantics. Corpus cases cover each of these distinctions.

Parametric rule headers `rule::_`, calls `rule::expression`, and `%if` conditions
operate on exact unsigned 64-bit `bigint` state. Updates include saturating
increment/decrement, masked bit slices, bitwise operations, and set/clear-bit;
predicates include comparisons, population counts and Boolean combinations.
Parameter state belongs to each Earley item and is included in completion keys,
so recursive invocations with different counters never share an incorrect nullable
completion. The corpus includes counted recursion, bit-permutation languages,
slices, maximum-u64 values, and invalid parameter declarations.

```lark
start: counted::0
counted::_: "a" counted::incr(_) %if lt(_, 3)
 | "" %if eq(_, 3)
```

The original and native validators both accept `aaa` and reject `aa` above.
All currently identified original-accepted constructs in the differential corpus
are implemented. This finite corpus is concrete compatibility evidence, not a
claim that arbitrary grammar equivalence has been proved.

Templates, terminal priorities, `%declare`, and `%override` are rejected by the
original vendored compiler too; their rejection is not a newly introduced gap.
Model-token and generation-control directives remain explicitly rejected because
the original completed-input validator uses a byte alphabet, not model token IDs.

The relevant upstream design references are the [LLGuidance syntax
reference](https://github.com/guidance-ai/llguidance/blob/main/docs/syntax.md) and
[Lark grammar reference](https://github.com/lark-parser/lark/blob/master/docs/grammar.md).
The checked-in source, rather than a newer upstream revision, is the compatibility
oracle for this migration. Common terminal patterns and the suffix-automaton
construction follow the vendored MIT-licensed LLGuidance implementation.
