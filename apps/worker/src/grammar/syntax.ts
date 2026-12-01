import { jsonSchemaGrammar, preserveJsonOrder } from './json-schema.js';
import { MASK, reference, fullReference, selfParameter, constantParameter, updateParameter, bitParameter, compareParameter, type ParameterExpression, type ParameterCondition, type ParameterReference } from './parameters.js';
import { parseJson } from '../json.js';
import { HttpError } from '../util.js';
import { wordChunks } from './substring.js';
import { common } from './common.js';
export type Alternative = Term[] & { condition?: ParameterCondition };
export type Expression = Alternative[];
export interface Term { atom: Atom; min: number; max: number }
export type Atom = { kind: 'literal'; value: string } | { kind: 'pattern'; value: string } | { kind: 'name'; value: string } | { kind: 'group'; expression: Expression } | { kind: 'not'; atom: Atom } | { kind: 'intersection'; expressions: Expression[] } | { kind: 'substring'; chunks: string[] } | { kind: 'nested'; grammar: SourceGrammar } | { kind: 'call'; name: string; argument: ParameterExpression } | { kind: 'json-number'; schema: Record<string, any> } | { kind: 'json-string'; schema: Record<string, any> } | { kind: 'json-key'; excluded: string[]; pattern?: string; excludedPatterns?: string[]; options?: Record<string,any> };
interface Token { kind: 'name' | 'literal' | 'pattern' | 'punct' | 'newline'; value: string }
export interface SourceGrammar { definitions: Map<string, Expression>; ignores: Expression[]; initialSkip: boolean; ignoreOnce: boolean; parametric: Set<string>; validators?: Map<string, (wire: string) => boolean> }
export function invalid(code = 'custom_tool_grammar_unavailable'): never { throw new HttpError(400, code, code.replaceAll('_', ' ')); }
export const quote = (text: string): string => text.replace(/[\\.\^$|?*+()\[\]{}]/g, '\\$&');

function quoted(source: string, offset: number): { value: string; end: number } {
  const delimiter = source[offset]!;
  const triple = source.slice(offset, offset + 3) === delimiter.repeat(3);
  const mark = triple ? delimiter.repeat(3) : delimiter;
  let end = offset + mark.length, raw = '';
  while (end < source.length) {
    if (source.startsWith(mark, end)) {
      if (delimiter === '"' && !triple) { try { return { value: JSON.parse(`"${raw}"`), end: end + 1 }; } catch { return invalid(); } }
      let value = '';
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== '\\') { value += raw[i]; continue; }
        const next = raw[++i];
        const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '\\': '\\', '"': '"', "'": "'" };
        if (next === 'u' || next === 'x') { const count = next === 'u' ? 4 : 2, hex = raw.slice(i + 1, i + 1 + count); if (!new RegExp(`^[0-9a-fA-F]{${count}}$`).test(hex)) return invalid(); value += String.fromCharCode(parseInt(hex, 16)); i += count; }
        else if (next !== undefined && Object.hasOwn(escapes, next)) value += escapes[next];
        else return invalid();
      }
      return { value, end: end + mark.length };
    }
    if (source[end] === '\\') { raw += source.slice(end, end + 2); end += 2; } else { raw += source[end]; end++; }
  }
  return invalid();
}
function tokens(source: string): Token[] {
  const result: Token[] = [];
  let offset = 0;
  while (offset < source.length) {
    const char = source[offset]!;
    if (' \t\r'.includes(char)) { offset++; continue; }
    if (char === '\\' && source[offset + 1] === '\n') { offset += 2; continue; }
    if (char === '#' || source.startsWith('//', offset)) { while (offset < source.length && source[offset] !== '\n') offset++; continue; }
    if (char === '\n') { result.push({ kind: 'newline', value: '\n' }); offset++; continue; }
    if (char === '"' || char === "'") {
      const string = quoted(source, offset); offset = string.end;
      if (source[offset] === 'i') { result.push({ kind: 'pattern', value: `(?i:${quote(string.value)})` }); offset++; }
      else result.push({ kind: 'literal', value: string.value });
      continue;
    }
    if (char === '/') {
      let end = offset + 1, pattern = '', bracket = false;
      for (; end < source.length; end++) {
        const value = source[end]!;
        if (value === '\\') { pattern += source.slice(end, end + 2); end++; continue; }
        if (value === '[') bracket = true;
        if (value === ']') bracket = false;
        if (value === '/') break;
        pattern += value;
      }
      if (end === source.length) return invalid();
      offset = end + 1;
      let flags = '';
      while (/[A-Za-z]/.test(source[offset] ?? '') && offset < source.length) flags += source[offset++];
      if (new Set(flags).size !== flags.length || /[^imsux]/.test(flags)) return invalid();
      if (flags.includes('x')) pattern = extendedPattern(pattern);
      flags = flags.replace(/[ux]/g, '');
      result.push({ kind: 'pattern', value: flags ? `(?${flags}:${pattern})` : pattern });
      continue;
    }
    const word = /^0x[0-9a-fA-F]+|^[A-Za-z_][A-Za-z_0-9]*|^[0-9]+/.exec(source.slice(offset));
    if (word) { result.push({ kind: 'name', value: word[0] }); offset += word[0].length; continue; }
    const operator = ['->','..','::'].find(item => source.startsWith(item, offset));
    if (operator) { result.push({ kind: 'punct', value: operator }); offset += operator.length; continue; }
    if ('%:,.|()[]{}?*+~!-=&<>@'.includes(char)) { result.push({ kind: 'punct', value: char }); offset++; continue; }
    return invalid();
  }
  if (result.length > 32768) return invalid('custom_tool_grammar_limit');
  return result;
}
function extendedPattern(pattern: string): string {
  let output = '', bracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') { output += pattern.slice(i, i + 2); i++; continue; }
    if (char === '[') bracket = true;
    if (char === ']') bracket = false;
    if (!bracket && char === '#') { while (i < pattern.length && pattern[i] !== '\n') i++; continue; }
    if (!bracket && /\s/.test(char)) continue;
    output += char;
  }
  return output;
}

export function parseGrammar(source: string): SourceGrammar { return parseTokens(tokens(source), 0); }

function parseTokens(input: Token[], nesting: number): SourceGrammar {
  if (nesting > 30) return invalid('custom_tool_grammar_limit');
  const definitions = new Map<string, Expression>(), ignores: Expression[] = [], parametric = new Set<string>();
  let offset = 0, nodes = 0, initialSkip = false, ignoreOnce = false;
  const peek = (value: string): boolean => input[offset]?.kind === 'punct' && input[offset]?.value === value;
  const take = (value: string): void => { if (!peek(value)) return invalid(); offset++; };
  const name = (): string => { const token = input[offset++]; if (token?.kind !== 'name' || !/^[A-Za-z_]/.test(token.value)) return invalid(); return token.value; };
  const newline = (): void => { while (input[offset]?.kind === 'newline') offset++; };
  const jsonValue = (): any => {
    const open = input[offset]?.value; if (open !== '{' && open !== '[') { const token=input[offset++]; if(!token)return invalid(); try{return parseJson(token.kind==='literal'?JSON.stringify(token.value):token.value);}catch{return invalid();} }
    let nesting = 0, wire = '';
    do {
      const token = input[offset++]; if (!token) return invalid();
      if (token.kind === 'newline') continue;
      if (token.kind === 'literal') wire += JSON.stringify(token.value);
      else { wire += token.value; if (token.value === '{' || token.value === '[') nesting++; if (token.value === '}' || token.value === ']') nesting--; }
    } while (nesting);
    try { return preserveJsonOrder(parseJson(wire),wire); } catch { return invalid(); }
  };
  const integer = (maximum = MASK): bigint => {
    const value = input[offset++]; if (value?.kind !== 'name' || !/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(value.value)) return invalid();
    const number = BigInt(value.value); if (number > maximum) return invalid(); return number;
  };
  const parameterRef = (): ParameterReference => {
    if (input[offset]?.value === '_') { offset++; return fullReference(); }
    take('['); const start = Number(integer(63n)); take(':'); const end = Number(integer(64n)); take(']'); if (end <= start) return invalid(); return reference(start, end);
  };
  const parameterExpression = (): ParameterExpression => {
    if (input[offset]?.value === '_') { offset++; return selfParameter; }
    if (/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(input[offset]?.value ?? '')) return constantParameter(integer());
    const kind = name(); take('(');
    if (kind === 'incr' || kind === 'decr') { const ref = parameterRef(); take(')'); return updateParameter(kind, ref); }
    if (kind === 'bit_and' || kind === 'bit_or') { const value = integer(); take(')'); return bitParameter(kind, value); }
    if (kind === 'set_bit' || kind === 'clear_bit') { const bit = integer(63n); take(')'); return bitParameter(kind === 'set_bit' ? 'bit_or' : 'bit_and', kind === 'set_bit' ? 1n << bit : MASK ^ (1n << bit)); }
    return invalid();
  };
  const parameterCondition = (depth = 0): ParameterCondition => {
    if (depth > 30) return invalid();
    const kind = name(); if (kind === 'true') return { accepts: () => true, needsInput: false };
    take('(');
    if (kind === 'and' || kind === 'or') { const left = parameterCondition(depth + 1); take(','); const right = parameterCondition(depth + 1); take(')'); return { needsInput: left.needsInput || right.needsInput, accepts: value => kind === 'and' ? left.accepts(value) && right.accepts(value) : left.accepts(value) || right.accepts(value) }; }
    if (kind === 'not') { const inner = parameterCondition(depth + 1); take(')'); return { needsInput: inner.needsInput, accepts: value => !inner.accepts(value) }; }
    if (kind === 'bit_set' || kind === 'bit_clear') { const bit = Number(integer(63n)); take(')'); return compareParameter('eq', reference(bit, bit + 1), kind === 'bit_set' ? 1n : 0n); }
    const ref = parameterRef();
    if (kind === 'is_zeros' || kind === 'is_ones') { take(')'); return compareParameter('eq', ref, kind === 'is_zeros' ? 0n : ref.mask >> ref.start); }
    if (!/^(?:bit_count_)?(?:eq|ne|lt|le|gt|ge)$/.test(kind)) return invalid();
    take(','); const expected = integer(kind.startsWith('bit_count_') ? 63n : MASK); take(')'); return compareParameter(kind, ref, expected);
  };
  function expression(depth = 0): Expression {
    if (depth > 30) return invalid('custom_tool_grammar_limit');
    const choices: Expression = [[]];
    let conjuncts: Term[][] = [];
    const finish = (): void => { if (conjuncts.length) { conjuncts.push(choices.at(-1)!); choices[choices.length - 1] = [{ atom: { kind: 'intersection', expressions: conjuncts.map(items => [items]) }, min: 1, max: 1 }]; conjuncts = []; } };
    for (;;) {
      const current = input[offset];
      if (!current || peek(')') || peek(']')) break;
      if (current.kind === 'newline') {
        let next = offset;
        while (input[next]?.kind === 'newline') next++;
        if (input[next]?.value === '|' || depth > 0) { offset = next; continue; }
        break;
      }
      if (peek('|')) { finish(); offset++; choices.push([]); continue; }
      if (peek('&')) { offset++; conjuncts.push(choices.at(-1)!); choices[choices.length - 1] = []; continue; }
      if (peek('->')) { offset++; name(); if (input[offset]?.kind !== 'newline' && offset !== input.length && !peek('|')) return invalid(); continue; }
      if (peek('%') && input[offset + 1]?.value === 'if') { offset += 2; choices.at(-1)!.condition = parameterCondition(); if (input[offset]?.kind !== 'newline' && offset < input.length && !peek('|') && !peek(')')) return invalid(); continue; }
      if (++nodes > 8192) return invalid('custom_tool_grammar_limit');
      let token = input[offset++];
      const negated = token.kind === 'punct' && token.value === '~';
      if (negated) token = input[offset++];
      if (!token) return invalid();
      let atom: Atom;
      if (token.kind === 'punct' && token.value === '%') {
        const directive = name();
        if (directive === 'lark') {
          take('{'); const begin = offset; let braces = 1;
          while (offset < input.length && braces) { const next = input[offset++]!; if (next.kind === 'punct' && next.value === '{') braces++; if (next.kind === 'punct' && next.value === '}') braces--; }
          if (braces) return invalid();
          atom = { kind: 'nested', grammar: parseTokens(input.slice(begin, offset - 1), nesting + 1) };
        } else if (directive === 'json') { atom = { kind: 'nested', grammar: jsonSchemaGrammar(jsonValue()) };
        } else if (directive === 'regex') {
        const value = jsonValue(), keys = ['substring_chars','substring_words','substring_chunks'].filter(key => value[key] != null);
        if (keys.length !== 1) return invalid();
        const key = keys[0]!, text = value[key];
        if (key === 'substring_chunks' ? !Array.isArray(text) || text.some(item => typeof item !== 'string') : typeof text !== 'string') return invalid();
        const chunks = key === 'substring_chunks' ? text : key === 'substring_chars' ? [...text] : wordChunks(text);
        if (chunks.length > 8192) return invalid('custom_tool_grammar_limit');
        atom = { kind: 'substring', chunks };
        } else return invalid();
      }
      else if (token.kind === 'literal' || token.kind === 'pattern') atom = { kind: token.kind, value: token.value };
      else if (token.kind === 'name' && /^[A-Za-z_]/.test(token.value)) atom = { kind: 'name', value: token.value };
      else if (token.value === '(' || token.value === '[') { atom = { kind: 'group', expression: expression(depth + 1) }; take(token.value === '(' ? ')' : ']'); }
      else if (token.value === '<' || token.value === '@') return invalid('custom_tool_generation_directive_unavailable');
      else return invalid();
      if (atom.kind === 'name' && atom.value === '_') return invalid();
      if (atom.kind === 'name' && peek('::')) { offset++; atom = { kind: 'call', name: atom.value, argument: parameterExpression() }; }
      if (atom.kind === 'literal' && peek('..')) {
        offset++; const last = input[offset++];
        if (last?.kind !== 'literal' || [...atom.value].length !== 1 || [...last.value].length !== 1 || atom.value.codePointAt(0)! > last.value.codePointAt(0)!) return invalid();
        atom = { kind: 'pattern', value: `[${quote(atom.value)}-${quote(last.value)}]` };
      }
      if (negated) atom = { kind: 'not', atom };
      let min = token.kind === 'punct' && token.value === '[' ? 0 : 1, max = 1;
      if (peek('?') || peek('*') || peek('+')) { const op = input[offset++].value; min = op === '+' ? 1 : 0; max = op === '?' ? 1 : Infinity; }
      else if (peek('~')) {
        offset++; const from = input[offset++];
        if (from?.kind !== 'name' || !/^\d+$/.test(from.value)) return invalid();
        min = max = Number(from.value);
        if (peek('..')) { offset++; const to = input[offset++]; if (to?.kind !== 'name' || !/^\d+$/.test(to.value)) return invalid(); max = Number(to.value); }
        if (min > max || max > 2147483647) return invalid('custom_tool_grammar_limit');
      }
      else if (peek('{')) {
        offset++;
        const from = peek(',') ? undefined : input[offset++];
        if (from && (from.kind !== 'name' || !/^\d+$/.test(from.value))) return invalid();
        min = from ? Number(from.value) : 0; max = min;
        if (peek(',')) { offset++; const to = peek('}') ? undefined : input[offset++]; if (to && (to.kind !== 'name' || !/^\d+$/.test(to.value))) return invalid(); max = to ? Number(to.value) : Infinity; }
        take('}');
        if (max === 0 || min > max || min > 2147483647 || max !== Infinity && max > 2147483647) return invalid();
      }
      choices.at(-1)!.push({ atom, min, max });
    }
    finish();
    return choices;
  }
  function importToken(imported: string, alias: string): void {
    const pattern = common.get(imported);
    if (!pattern || definitions.has(alias)) return invalid();
    definitions.set(alias, [[{ atom: { kind: 'pattern', value: pattern }, min: 1, max: 1 }]]);
  }
  while (offset < input.length) {
    newline(); if (offset === input.length) break;
    if (peek('%')) {
      offset++; const directive = name();
      if (directive === 'ignore') { ignores.push(expression()); continue; }
      if (directive === 'import') {
        if (name() !== 'common') return invalid();
        if (peek('.')) { offset++; const imported = name(); let alias = imported; if (peek('->')) { offset++; alias = name(); } importToken(imported, alias); }
        else { take('('); do { importToken(name(), input[offset - 1]!.value); if (!peek(',')) break; offset++; } while (!peek(')')); take(')'); }
        if (input[offset]?.kind !== 'newline' && offset < input.length) return invalid();
        continue;
      }
      if (directive === 'llguidance') {
        take('{');
        while (!peek('}')) {
          const key = input[offset++];
          if (key?.kind !== 'literal') return invalid(); take(':');
          const value = input[offset++];
          if (!value || !['true','false'].includes(value.value)) return invalid();
          if (key.value === 'allow_initial_skip') initialSkip = value.value === 'true';
          else if (key.value === 'ignore_once') ignoreOnce = value.value === 'true';
          else if (!['no_forcing','allow_invalid_utf8'].includes(key.value)) return invalid();
          if (!peek(',')) break; offset++;
        }
        take('}'); continue;
      }
      return invalid();
    }
    if (peek('?') || peek('!')) offset++;
    const rule = name();
    if (definitions.has(rule)) return invalid();
    if (rule === '_') return invalid();
    if (peek('::')) { if(rule===rule.toUpperCase())return invalid(); offset++; if (name() !== '_') return invalid(); parametric.add(rule); }
    if (peek('[')) {
      offset++;
      while (!peek(']')) {
        const property = name();
        if (!['capture','stop_capture'].includes(property)) return invalid('custom_tool_generation_directive_unavailable');
        if (peek('=')) { offset++; if (input[offset++]?.kind !== 'literal') return invalid(); }
        if (!peek(',')) break; offset++;
      }
      take(']');
    }
    take(':'); definitions.set(rule, expression());
  }
  if (nesting === 0 && !definitions.has('start')) return invalid();
  return { definitions, ignores, initialSkip, ignoreOnce, parametric };
}
