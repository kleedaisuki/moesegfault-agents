import { jsonKeyMatcher, jsonStringPattern, jsonValueMatcher, jsonKeyPattern } from './grammar/json-schema.js';
import { selfParameter, type ParameterExpression, type ParameterCondition } from './grammar/parameters.js';
import { SubstringLanguage } from './grammar/substring.js';
import { BooleanRegex, BooleanPattern } from './grammar/boolean.js';
import { RE2JS } from 're2js';
import { HttpError, encoder } from './util.js';
import { parseGrammar, invalid, quote, type Atom, type Expression, type Term } from './grammar/syntax.js';

interface Terminal { pattern: string; compiled?: RE2JS; boolean?: {longest(input:string,position:number,charge:()=>void):number}; empty: boolean; accepts?: (wire: string) => boolean }
interface Symbol { terminal: boolean; id: number; argument?: ParameterExpression }
interface Production { lhs: number; rhs: Symbol[]; lexer: number; condition?: ParameterCondition; constraint?: (wire: string) => boolean }
interface Profile { skip?: number; initialSkip: boolean; ignoreOnce: boolean; ignores: Expression[] }
interface State { production: number; dot: number; origin: number; skipped?: boolean; lexerOrigin?: number; parameter?: bigint }
interface Row { states: State[]; known: Set<string>; waiting: Map<number, State[]>; complete: Set<string> }
export interface LarkGrammar { accepts(input: string): boolean }
const terminalName = (name: string): boolean => name === name.toUpperCase();
const symbol = (id: number, terminal = false, argument?: ParameterExpression): Symbol => ({ id, terminal, argument });

class Compiler {
  readonly terminals: Terminal[] = [];
  readonly productions: Production[] = [];
  readonly byName = new Map<string, number>();
  private names: string[] = [];
  readonly byLhs = new Map<number, number[]>();
  private patterns = new Map<string, string>();
  private namedTerminals = new Map<string, Symbol>();
  private compiling = new Set<string>();
  private temporary = 0;
  private weight = 0;
  private activeProfile = 0;
  private profiles: Profile[];
  private owners = new Map<string, number>();
  private terminalNames = new Set<string>();
  private parametric = new Set<string>();
  private validators = new Map<string, (wire: string) => boolean>();
  constructor(private source: ReturnType<typeof parseGrammar>) {
    this.parametric = new Set(source.parametric); this.validators = new Map(source.validators);
    this.profiles = [{ ignores: source.ignores, initialSkip: source.initialSkip, ignoreOnce: source.ignoreOnce }];
    for (const name of source.definitions.keys()) { this.owners.set(name, 0); if (terminalName(name)) this.terminalNames.add(name); }
  }
  private charge(amount = 1): void { if ((this.weight += amount) > 8192) invalid('custom_tool_grammar_limit'); }
  private regex(pattern: string): Symbol {
    const existing = this.terminals.findIndex(terminal => terminal.pattern === pattern);
    if (existing >= 0) return symbol(existing, true);
    this.charge();
    if (this.terminals.length >= 4096 || pattern.length > 256 * 1024) invalid('custom_tool_grammar_limit');
    let compiled: RE2JS;
    try { compiled = RE2JS.compile(pattern); } catch { return invalid(); }
    const id = this.terminals.length;
    this.terminals.push({ pattern, compiled, empty: compiled.matcher('').matches() });
    return symbol(id, true);
  }
  private name(name: string): number {
    if (!this.byName.has(name)) { this.charge(); this.byName.set(name, this.byName.size); this.names.push(name); }
    return this.byName.get(name)!;
  }
  private add(lhs: number, rhs: Symbol[], condition?: ParameterCondition): void {
    this.charge(rhs.length + 1);
    const id = this.productions.length;
    this.productions.push({ lhs, rhs, lexer: this.activeProfile, condition });
    const alternatives = this.byLhs.get(lhs) ?? [];
    alternatives.push(id); this.byLhs.set(lhs, alternatives);
  }
  private terminalPattern(name: string): string {
    const cached = this.patterns.get(name);
    if (cached !== undefined) return cached;
    if (this.compiling.has(name)) return invalid();
    const expression = this.source.definitions.get(name);
    if (!expression || !this.terminalNames.has(name)) return invalid();
    this.compiling.add(name);
    try { const pattern = this.pattern(expression); this.patterns.set(name, pattern); return pattern; }
    finally { this.compiling.delete(name); }
  }
  private patternAtom(atom: Atom): string {
    if (atom.kind === 'literal') return quote(atom.value);
    if (atom.kind === 'pattern') return atom.value;
    if (atom.kind === 'name') return this.terminalPattern(atom.value);
    if (atom.kind === 'group') return this.pattern(atom.expression);
    throw new BooleanPattern();
  }
  private pattern(expression: Expression): string {
    if (expression.some(choice => choice.condition?.needsInput)) return invalid();
    const result = `(?:${expression.map(choice => choice.map(term => {
      const atom = `(?:${this.patternAtom(term.atom)})`;
      return `${atom}${quantifier(term)}`;
    }).join('')).join('|')})`;
    if (result.length > 256 * 1024) return invalid('custom_tool_grammar_limit');
    return result;
  }
  private terminal(expression: Expression, name?: string): Symbol {
    if (name && this.namedTerminals.has(name)) return this.namedTerminals.get(name)!;
    let result: Symbol;
    try { result = this.regex(this.pattern(expression)); }
    catch (error) {
      if (!(error instanceof BooleanPattern)) throw error;
      this.charge(); const boolean = new BooleanRegex(expression, this.source.definitions, this.terminalNames);
      const empty = boolean.longest('', 0, () => this.charge()) === 0;
      result = symbol(this.terminals.length, true);
      this.terminals.push({ pattern: `$boolean${this.terminals.length}`, boolean, empty });
    }
    if (name) this.namedTerminals.set(name, result); return result;
  }
  private atom(atom: Atom): Symbol {
    if (atom.kind === 'literal') return this.regex(quote(atom.value));
    if (atom.kind === 'pattern') return this.regex(atom.value);
    if (atom.kind === 'call') {
      if (!this.parametric.has(atom.name) || !this.source.definitions.has(atom.name)) return invalid();
      return symbol(this.name(atom.name), false, atom.argument);
    }
    if (atom.kind === 'name') {
      if (this.parametric.has(atom.value)) return invalid();
      if (!this.source.definitions.has(atom.value)) return invalid();
      return this.terminalNames.has(atom.value) ? this.terminal(this.source.definitions.get(atom.value)!, atom.value) : symbol(this.name(atom.value));
    }
    if (atom.kind === 'json-number' || atom.kind === 'json-string') { this.charge(); const id=this.terminals.length; this.terminals.push({pattern:`$json-value${id}`,boolean:jsonValueMatcher(atom.schema,atom.kind==='json-string'),empty:false}); return symbol(id,true); }
    if (atom.kind === 'json-key') {
      this.charge(); const compiled = RE2JS.compile(jsonKeyPattern(atom)), id = this.terminals.length;
      this.terminals.push({ pattern:`$json-key${id}`,compiled,empty:false,accepts:jsonKeyMatcher(atom) }); return symbol(id,true);
    }
    if (atom.kind === 'nested') return symbol(this.nested(atom.grammar));
    if (atom.kind === 'substring') { this.charge(atom.chunks.length); const terminal = symbol(this.terminals.length, true); this.terminals.push({ pattern: `$substring${this.terminals.length}`, boolean: new SubstringLanguage(atom.chunks), empty: true }); return terminal; }
    if (atom.kind === 'intersection') return invalid();
    if (atom.kind === 'not') return this.terminal([[{ atom, min: 1, max: 1 }]]);
    const name = this.name(`$group${this.temporary++}`);
    this.expression(name, atom.expression);
    return symbol(name, false, selfParameter);
  }
  private term(term: Term): Symbol[] {
    const atom = this.atom(term.atom);
    if (term.min === 1 && term.max === 1) return [atom];
    if (term.max === Infinity) {
      const tail = this.name(`$repeat${this.temporary++}`);
      this.add(tail, []); this.add(tail, [atom, symbol(tail, false, selfParameter)]);
      return term.min <= 1 ? [...(term.min ? [atom] : []), symbol(tail, false, selfParameter)] : [...this.term({ ...term, max: term.min }), symbol(tail, false, selfParameter)];
    }
    const powers = new Map<number, Symbol>();
    const exact = (count: number): Symbol[] => {
      if (count === 0) return [];
      if (count === 1) return [atom];
      const power = 2 ** Math.floor(Math.log2(count));
      let repeated = powers.get(power);
      if (!repeated) { const node = this.name(`$exact${this.temporary++}`); this.add(node, [...exact(power / 2), ...exact(power / 2)]); repeated = symbol(node, false, selfParameter); powers.set(power, repeated); }
      return [repeated, ...exact(count - power)];
    };
    const bounded = new Map<number, Symbol>();
    const optional = (maximum: number): Symbol[] => {
      if (maximum === 0) return [];
      const cached = bounded.get(maximum); if (cached) return [cached];
      const node = this.name(`$bounded${this.temporary++}`), result = symbol(node, false, selfParameter);
      bounded.set(maximum, result);
      const power = 2 ** Math.floor(Math.log2(maximum));
      this.add(node, optional(power - 1)); this.add(node, [...exact(power), ...optional(maximum - power)]);
      return [result];
    };
    return [...exact(term.min), ...optional(term.max - term.min)];
  }

  private nested(grammar: ReturnType<typeof parseGrammar>): number {
    if (!grammar.definitions.has('start') || grammar.parametric.has('start')) return invalid();
    const prefix = `$nested${this.temporary++}.`, owner = this.profiles.length;
    const remapAtom = (atom: Atom): Atom => {
      if (atom.kind === 'name') return { ...atom, value: `${prefix}${atom.value}` };
      if (atom.kind === 'call') return { ...atom, name: `${prefix}${atom.name}` };
      if (atom.kind === 'group') return { ...atom, expression: remap(atom.expression) };
      if (atom.kind === 'not') return { ...atom, atom: remapAtom(atom.atom) };
      if (atom.kind === 'intersection') return { ...atom, expressions: atom.expressions.map(remap) };
      return atom;
    };
    const remap = (expression: Expression): Expression => expression.map(choice => Object.assign(choice.map(term => ({ ...term, atom: remapAtom(term.atom) })), { condition: choice.condition }));
    this.profiles.push({ ignores: grammar.ignores.map(remap), initialSkip: false, ignoreOnce: grammar.ignoreOnce });
    for (const [name, expression] of grammar.definitions) {
      const qualified = `${prefix}${name}`; this.source.definitions.set(qualified, remap(expression)); this.owners.set(qualified, owner);
      if (terminalName(name)) this.terminalNames.add(qualified);
      if (grammar.parametric.has(name)) this.parametric.add(qualified);
      const validator = grammar.validators?.get(name); if(validator)this.validators.set(qualified,validator);
    }
    return this.name(`${prefix}start`);
  }
  private needsParameter(expression: Expression): boolean {
    const atom = (value: Atom): boolean => value.kind === 'call' ? value.argument.needsInput : value.kind === 'group' ? this.needsParameter(value.expression) : value.kind === 'not' ? atom(value.atom) : value.kind === 'intersection' ? value.expressions.some(items => this.needsParameter(items)) : false;
    return expression.some(choice => choice.condition?.needsInput || choice.some(term => atom(term.atom)));
  }
  private expression(lhs: number, expression: Expression): void {
    for (const choice of expression) { this.add(lhs, choice.flatMap(term => this.term(term)), choice.condition); const name = this.names[lhs]; if(name)this.productions.at(-1)!.constraint=this.validators.get(name); }
  }
  compile(): LarkGrammar {
    if (this.parametric.has('start')) return invalid();
    this.name('start');
    const compiled = new Set<string>();
    for (;;) {
      const pending = [...this.byName.keys()].find(name => this.source.definitions.has(name) && !compiled.has(name));
      if (!pending) break;
      compiled.add(pending); this.activeProfile = this.owners.get(pending) ?? 0;
      if (this.parametric.has(pending) !== this.needsParameter(this.source.definitions.get(pending)!)) return invalid();
      this.expression(this.name(pending), this.source.definitions.get(pending)!);
    }
    for (const profile of this.profiles) profile.skip = profile.ignores.length ? this.terminal(profile.ignores.flat()).id : undefined;
    this.activeProfile = 0;
    const start = this.name('$accept'); this.add(start, [symbol(this.name('start'))]);
    return new Recognizer(this.productions, this.byLhs, this.terminals, start, this.profiles);
  }
}
function quantifier(term: Term): string {
  if (term.min === 1 && term.max === 1) return '';
  if (term.max === Infinity) return term.min === 0 ? '*' : term.min === 1 ? '+' : `{${term.min},}`;
  return term.min === term.max ? `{${term.min}}` : `{${term.min},${term.max}}`;
}

class Recognizer implements LarkGrammar {
  constructor(private productions: Production[], private byLhs: Map<number, number[]>, private terminals: Terminal[], private start: number, private profiles: Profile[]) {}
  accepts(input: string): boolean {
    if (encoder.encode(input).length > 64 * 1024) throw new HttpError(400, 'custom_tool_input_limit');
    const chart = new Map<number, Row>(), matches = new Map<string, number>();
    let total = 0;
    const charge = (): void => { if (++total > 200000) throw new HttpError(400, 'custom_tool_validation_limit'); };
    const row = (position: number): Row => {
      let value = chart.get(position);
      if (!value) { value = { states: [], known: new Set(), waiting: new Map(), complete: new Set() }; chart.set(position, value); }
      return value;
    };
    const add = (position: number, state: State): void => {
      if (state.dot === 0 && this.productions[state.production]!.condition && !this.productions[state.production]!.condition!.accepts(state.parameter ?? 0n)) return;
      const target = row(position), key = `${state.production}:${state.dot}:${state.origin}:${state.skipped ? 1 : 0}:${state.lexerOrigin ?? 0}:${state.parameter ?? 0n}`;
      if (target.known.has(key)) return;
      if (++total > 200000 || target.states.length >= 256) throw new HttpError(400, 'custom_tool_validation_limit');
      target.known.add(key); target.states.push(state);
      const next = this.productions[state.production]!.rhs[state.dot];
      if (next && !next.terminal) { const waiting = target.waiting.get(next.id) ?? []; waiting.push(state); target.waiting.set(next.id, waiting); }
    };
    const advance = (position: number, state: State, skipped = state.skipped): void => add(position, { ...state, dot: state.dot + 1, skipped });
    const match = (terminal: number, position: number): number => {
      const key = `${terminal}:${position}`, cached = matches.get(key);
      if (cached !== undefined) return cached;
      const definition = this.terminals[terminal]!;
      const matcher = definition.compiled?.matcher(input.slice(position));
      let end = definition.boolean ? definition.boolean.longest(input, position, charge) : matcher!.lookingAt() ? position + matcher!.end() : -1;
      if (end >= position && definition.accepts && !definition.accepts(input.slice(position,end))) end = -1;
      matches.set(key, end); return end;
    };
    for (const production of this.byLhs.get(this.start)!) add(0, { production, dot: 0, origin: 0 });
    for (let position = 0; position <= input.length; position++) {
      const current = chart.get(position); if (!current) continue;
      for (let index = 0; index < current.states.length; index++) {
        const state = current.states[index]!, production = this.productions[state.production]!, next = production.rhs[state.dot];
        if (!next) {
          if(production.constraint && !production.constraint(input.slice(state.origin,position)))continue;
          if (state.origin === position) current.complete.add(`${production.lhs}:${state.parameter ?? 0n}`);
          for (const parent of row(state.origin).waiting.get(production.lhs) ?? []) {
            const expected = this.productions[parent.production]!.rhs[parent.dot]!;
            if ((expected.argument?.apply(parent.parameter ?? 0n) ?? 0n) === (state.parameter ?? 0n)) advance(position, parent, state.skipped);
          }
        } else if (!next.terminal) {
          for (const child of this.byLhs.get(next.id) ?? []) add(position, { production: child, dot: 0, origin: position, skipped: state.skipped, lexerOrigin: this.productions[child]!.lexer === production.lexer ? state.lexerOrigin : position, parameter: next.argument?.apply(state.parameter ?? 0n) ?? 0n });
          if (current.complete.has(`${next.id}:${next.argument?.apply(state.parameter ?? 0n) ?? 0n}`)) advance(position, state);
        } else if (this.terminals[next.id]!.empty) advance(position, state);
      }
      // LLGuidance uses maximal contextual lexemes, not every valid regex prefix.
      const expected = current.states.filter(state => this.productions[state.production]!.rhs[state.dot]?.terminal);
      let longest = position;
      const ends = new Map<number, number>();
      for (const state of expected) {
        const terminal = this.productions[state.production]!.rhs[state.dot]!.id;
        if (!ends.has(terminal)) ends.set(terminal, match(terminal, position));
        longest = Math.max(longest, ends.get(terminal)!);
      }
      const skipped = new Map<State, number>();
      for (const state of expected) {
        const profile = this.profiles[this.productions[state.production]!.lexer]!;
        const end = profile.skip !== undefined && (position > (state.lexerOrigin ?? 0) || profile.initialSkip) && (!profile.ignoreOnce || !state.skipped) ? match(profile.skip, position) : -1;
        skipped.set(state, end); longest = Math.max(longest, end);
      }
      if (longest <= position) continue;
      for (const state of expected) {
        const terminal = this.productions[state.production]!.rhs[state.dot]!.id;
        if (ends.get(terminal) === longest) advance(longest, state, false);
        if (skipped.get(state) === longest) add(longest, { ...state, skipped: this.profiles[this.productions[state.production]!.lexer]!.ignoreOnce });
      }
    }
    return row(input.length).states.some(state => { const production = this.productions[state.production]!; return production.lhs === this.start && state.origin === 0 && state.dot === production.rhs.length; });
  }
}
let cached: { definition: string; grammar: LarkGrammar } | undefined;
export function compileLark(definition: string): LarkGrammar {
  if (!definition.trim() || definition.includes('\0') || encoder.encode(definition).length > 64 * 1024) return invalid('invalid_custom_tool_grammar');
  if (cached?.definition === definition) return cached.grammar;
  cached = undefined;
  const grammar = new Compiler(parseGrammar(definition)).compile();
  cached = { definition, grammar }; return grammar;
}
