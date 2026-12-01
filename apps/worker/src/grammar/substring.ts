interface State { length: number; link: number; next: Map<string, number> }
export class SubstringLanguage {
  private states: State[] = [{ length: 0, link: -1, next: new Map() }];
  constructor(chunks: readonly string[]) {
    let last = 0;
    for (const chunk of chunks) {
      const current = this.states.length;
      this.states.push({ length: this.states[last]!.length + 1, link: 0, next: new Map() });
      let previous = last;
      while (previous >= 0 && !this.states[previous]!.next.has(chunk)) { this.states[previous]!.next.set(chunk, current); previous = this.states[previous]!.link; }
      if (previous >= 0) {
        const target = this.states[previous]!.next.get(chunk)!;
        if (this.states[previous]!.length + 1 === this.states[target]!.length) this.states[current]!.link = target;
        else {
          const clone = this.states.length, original = this.states[target]!;
          this.states.push({ length: this.states[previous]!.length + 1, link: original.link, next: new Map(original.next) });
          while (previous >= 0 && this.states[previous]!.next.get(chunk) === target) { this.states[previous]!.next.set(chunk, clone); previous = this.states[previous]!.link; }
          this.states[target]!.link = clone; this.states[current]!.link = clone;
        }
      }
      last = current;
    }
  }
  longest(input: string, position: number, charge: () => void): number {
    const pending: [number, number][] = [[0, position]], seen = new Set<string>();
    let longest = position;
    while (pending.length) {
      const [state, offset] = pending.pop()!, key = `${state}:${offset}`;
      if (seen.has(key)) continue;
      seen.add(key); charge(); longest = Math.max(longest, offset);
      for (const [chunk, target] of this.states[state]!.next) if (input.startsWith(chunk, offset)) pending.push([target, offset + chunk.length]);
    }
    return longest;
  }
  accepts(input: string, charge: () => void): boolean { return this.longest(input, 0, charge) === input.length; }
}

export function wordChunks(input: string): string[] {
  const kind = (char: string): number => /\p{White_Space}/u.test(char) ? 0 : /[\p{Alphabetic}\p{Number}_]/u.test(char) ? 1 : 2;
  const chunks: string[] = [];
  let previous = -1;
  for (const char of input) {
    const type = kind(char);
    if (type !== previous) chunks.push(char); else chunks[chunks.length - 1] += char;
    previous = type;
  }
  return chunks;
}
