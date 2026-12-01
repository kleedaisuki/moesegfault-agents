import { RE2JS } from 're2js';
import { compileLark } from './grammar.js';
import { HttpError } from './util.js';

type Grammar = { accepts(input: string): boolean };
type Syntax = 'lark' | 'regex';

let last: { syntax: Syntax; definition: string; grammar: Grammar } | undefined;

export function clientGrammar(syntax: Syntax, definition: string): Grammar {
  if (last?.syntax === syntax && last.definition === definition) return last.grammar;
  const grammar = syntax === 'lark' ? compileLark(definition) : compileRegex(definition);
  last = { syntax, definition, grammar };
  return grammar;
}

function compileRegex(definition: string): Grammar {
  try {
    const regex = RE2JS.compile(definition);
    return { accepts: input => regex.matches(input) };
  } catch {
    throw new HttpError(400, 'invalid_custom_tool_grammar', 'Invalid custom tool grammar');
  }
}
