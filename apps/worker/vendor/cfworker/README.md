# @cfworker/json-schema 4.1.7

The TypeScript source is from the published [npm package](https://www.npmjs.com/package/@cfworker/json-schema/v/4.1.7),
[upstream commit](https://github.com/cfworker/cfworker/tree/a76c3c984424ae80bc762b2a278fa1797357cd1a).
The MIT license accompanies the source.

Local patches: use the default base URL directly (server-only runtime) and replace the two executions of caller-supplied regexes in
`validate.ts` with the bounded RE2 matcher in `src/schema-pattern.ts`.
The archived backend also uses a linear-time regex engine for JSON Schema.
The tool validator accepts exactly one local schema resource, so draft 2020-12
`$dynamicRef` can use the same URL index as `$ref`: no other resource can
override its anchor in the [dynamic scope](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.3.2).
No global RegExp replacement or code generation is involved.

Numeric validation is patched to consume the original JSON number lexemes from
`src/json.ts`, including through recursive schema applications and local
references. `src/schema-numbers.ts` performs bounded exact decimal comparisons,
integrality and divisibility; deep equality also uses it for `const`, `enum`,
and `uniqueItems`. Schema cloning must preserve the lexeme side table. The
application retains the archived backend's explicit expanded-digit and
validation-work budgets; this is not a binary64 precision restriction.
