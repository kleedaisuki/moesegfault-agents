import { SubstringLanguage } from './substring.js';
import { RE2JS } from 're2js';
import { invalid, quote, type Atom, type Expression, type Term } from './syntax.js';

export class BooleanPattern extends Error {}

export class BooleanRegex {
  private patterns = new Map<Atom, RE2JS>();
  private ids = new Map<object, number>();
  private substrings = new Map<Atom, SubstringLanguage>();
  constructor(private expression: Expression, private definitions: Map<string, Expression>, private terminalNames?: Set<string>) {
    this.prepare(expression, new Set());
  }
  private prepare(expression: Expression, active: Set<string>): void {
    for (const choice of expression) for (const term of choice) this.prepareAtom(term.atom, active);
  }
  private prepareAtom(atom: Atom, active: Set<string>): void {
    if (atom.kind === 'literal' || atom.kind === 'pattern') {
      try { this.patterns.set(atom, RE2JS.compile(atom.kind === 'literal' ? quote(atom.value) : atom.value)); } catch { return invalid(); }
      return;
    }
    if (atom.kind === 'nested' || atom.kind === 'call' || atom.kind === 'json-key' || atom.kind === 'json-number' || atom.kind === 'json-string') return invalid();
    if (atom.kind === 'substring') { this.substrings.set(atom, new SubstringLanguage(atom.chunks)); return; }
    if (atom.kind === 'group') { this.prepare(atom.expression, active); return; }
    if (atom.kind === 'not') { this.prepareAtom(atom.atom, active); return; }
    if (atom.kind === 'intersection') { for (const expression of atom.expressions) this.prepare(expression, active); return; }
    const name = atom.value, expression = this.definitions.get(name);
    if (!expression || !(this.terminalNames ? this.terminalNames.has(name) : name === name.toUpperCase()) || active.has(name)) return invalid();
    active.add(name); this.prepare(expression, active); active.delete(name);
  }
  longest(input: string, position: number, charge: () => void): number {
    const memo = new Map<string, boolean>();
    const tails = new WeakMap<Term[], Term[]>(), heads = new WeakMap<Term[], Term[]>();
    const identity = (node: object): number => { let id = this.ids.get(node); if (id === undefined) { id = this.ids.size; this.ids.set(node, id); } return id; };
    const cached = (node: object, start: number, end: number, evaluate: () => boolean): boolean => {
      const key = `${identity(node)}:${start}:${end}`, previous = memo.get(key);
      if (previous !== undefined) return previous;
      charge(); const result = evaluate(); memo.set(key, result); return result;
    };
    const atom = (node: Atom, start: number, end: number): boolean => cached(node, start, end, () => {
      if (node.kind === 'literal' || node.kind === 'pattern') return this.patterns.get(node)!.matcher(input.slice(start, end)).matches();
      if (node.kind === 'substring') return this.substrings.get(node)!.accepts(input.slice(start, end), charge);
      if (node.kind === 'not') return !atom(node.atom, start, end);
      if (node.kind === 'intersection') return node.expressions.every(expression => expressionMatch(expression, start, end));
      if (node.kind === 'nested' || node.kind === 'call' || node.kind === 'json-key' || node.kind === 'json-number' || node.kind === 'json-string') return invalid();
      return expressionMatch(node.kind === 'group' ? node.expression : this.definitions.get(node.value)!, start, end);
    });
    const repeat = (term: Term, start: number, end: number): Set<number> => {
      const accepted = new Set<number>(), max = term.max === Infinity ? end - start + term.min + 1 : term.max;
      let positions = new Set([start]);
      if (term.min === 0) accepted.add(start);
      for (let count = 1; count <= max && positions.size; count++) {
        const next = new Set<number>();
        for (const from of positions) for (let to = from; to <= end; to++) {
          if (to > from && to < input.length && input.charCodeAt(to) >= 0xdc00 && input.charCodeAt(to) <= 0xdfff) continue;
          if (atom(term.atom, from, to)) next.add(to);
        }
        if (count >= term.min) for (const position of next) accepted.add(position);
        if (term.max === Infinity && count >= term.min && next.size === positions.size && [...next].every(position => positions.has(position))) break;
        positions = next;
      }
      return accepted;
    };
    const sequence = (terms: Term[], start: number, end: number): boolean => cached(terms, start, end, () => {
      if (!terms.length) return start === end;
      const first = terms[0]!, last = terms.at(-1)!;
      if (terms.length === 1 && first.min === 1 && first.max === 1) return atom(first.atom, start, end);
      if (first.min === 1 && first.max === 1 && first.atom.kind === 'literal') {
        let tail = tails.get(terms); if (!tail) { tail = terms.slice(1); tails.set(terms, tail); }
        return start + first.atom.value.length <= end && input.startsWith(first.atom.value, start) && sequence(tail, start + first.atom.value.length, end);
      }
      if (last.min === 1 && last.max === 1 && last.atom.kind === 'literal') {
        let head = heads.get(terms); if (!head) { head = terms.slice(0, -1); heads.set(terms, head); }
        const from = end - last.atom.value.length;
        return from >= start && input.startsWith(last.atom.value, from) && sequence(head, start, from);
      }
      let positions = new Set([start]);
      for (const term of terms) {
        const next = new Set<number>();
        for (const position of positions) for (const last of repeat(term, position, end)) next.add(last);
        positions = next; if (!positions.size) return false;
      }
      return positions.has(end);
    });
    const expressionMatch = (expression: Expression, start: number, end: number): boolean => cached(expression, start, end, () => expression.some(terms => sequence(terms, start, end)));
    for (let end = input.length; end >= position; end--) {
      if (end > position && end < input.length && input.charCodeAt(end) >= 0xdc00 && input.charCodeAt(end) <= 0xdfff) continue;
      if (expressionMatch(this.expression, position, end)) return end;
    }
    return -1;
  }
}
