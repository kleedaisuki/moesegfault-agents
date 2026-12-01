import { parseJson, stringifyJson, canonicalJson, cloneJson, copyNumberSources, compareJsonKeys } from './json.js';
import { Environment, Interpreter, tokenize, parse } from '@huggingface/jinja';
import type { Env } from './types.js';
import { HttpError, encoder, sha256hex } from './util.js';
import type { Value } from './provider.js';

export interface ResolvedPrompt {
  id: string;
  version: string;
  digest: string;
  instructions: string | null;
  input: Value[];
}
const maxTextBytes = 256 * 1024;
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const name = (value: unknown): value is string => typeof value === 'string' && !!value && encoder.encode(value).length <= 128 && !/\p{Cc}/u.test(value);
const fail = (code = 'invalid_prompt_variables', status = 400): never => { throw new HttpError(status, code, code); };
function only(value: unknown, allowed: string[], code = 'prompt_registry_invalid', status = 503): asserts value is Record<string, any> {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(code, status);
}
type Runtime = ReturnType<Interpreter['evaluate']>;
interface RuntimeCore {
  renderIf(node: Value, environment: Environment): string;
  renderFor(node: Value, environment: Environment): string;
  executeSet(node: Value, environment: Environment): void;
}
function runtime(value: unknown): Runtime { return new Environment().set('value', value); }
function quote(value: string): string {
  const delimiter = value.includes("'") && !value.includes('"') ? '"' : "'";
  let output = delimiter;
  for (const char of value) {
    if (char === delimiter || char === '\\') output += `\\${char}`;
    else if (char === '\n') output += '\\n';
    else if (char === '\r') output += '\\r';
    else if (char === '\t') output += '\\t';
    else if (/\p{Cc}/u.test(char)) { const point = char.codePointAt(0)!; output += `\\${point <= 255 ? 'x' : point <= 65535 ? 'u' : 'U'}${point.toString(16).padStart(point <= 255 ? 2 : point <= 65535 ? 4 : 8, '0')}`; }
    else output += char;
  }
  return output + delimiter;
}
function display(value: Runtime, nested = false): string {
  if (value.type === 'UndefinedValue') return fail();
  if (value.type === 'NullValue') return 'None';
  if (value.type === 'BooleanValue') return value.value ? 'True' : 'False';
  if (value.type === 'StringValue') return nested ? quote(String(value.value)) : String(value.value);
  if (value.type === 'ArrayValue' || value.type === 'TupleValue') return `[${(value.value as Runtime[]).map(item => display(item, true)).join(', ')}]`;
  if (value.type === 'ObjectValue') return `{${[...(value.value as Map<string, Runtime>).entries()].sort(([a], [b]) => compareJsonKeys(a, b)).map(([key, item]) => `${quote(key)}: ${display(item, true)}`).join(', ')}}`;
  if (value.type === 'FloatValue' && Number.isInteger(value.value)) return `${value.value}.0`;
  return String(value.value);
}
class PromptInterpreter extends Interpreter {
  private fuel = 100000;
  private allowUndefined = 0;
  private renderDepth = 0;
  private loopBudgets: { depth: number; bytes: number }[] = [];
  constructor(environment: Environment) {
    super(environment);
    // The pinned interpreter exposes expression evaluation publicly, but block
    // formatting is internal. Override only that hook to retain MiniJinja's
    // formatter and incremental output bound without forking the parser/VM.
    Object.defineProperty(this, 'renderBlock', { value: (nodes: Value[], env: Environment): string => this.renderStatements(nodes, env) });
  }
  private renderStatements(nodes: Value[], environment: Environment): string {
    const core = this as unknown as RuntimeCore, parts: string[] = [];
    let bytes = 0; this.renderDepth++;
    try {
      for (const node of nodes) {
        if (--this.fuel < 0) fail();
        let text = '';
        if (node.type === 'StringLiteral') text = node.value;
        else if (node.type === 'If') text = core.renderIf(node, environment);
        else if (node.type === 'For') {
          this.loopBudgets.push({ depth: this.renderDepth + 1, bytes: 0 });
          try { text = core.renderFor(node, environment); } finally { this.loopBudgets.pop(); }
        } else if (node.type === 'Set') core.executeSet(node, environment);
        else if (node.type !== 'Comment') text = display(this.evaluate(node, environment));
        bytes += encoder.encode(text).length;
        if (bytes > maxTextBytes) fail();
        parts.push(text);
      }
      const budget = this.loopBudgets.at(-1);
      if (budget?.depth === this.renderDepth) { budget.bytes += bytes; if (budget.bytes > maxTextBytes) fail(); }
      return parts.join('');
    } finally { this.renderDepth--; }
  }
  private filter(node: Value, environment: Environment): Runtime | undefined {
    const name = node.filter?.value ?? node.filter?.callee?.value;
    if (['escape', 'e', 'forceescape', 'string', 'length', 'count', 'safe', 'tojson'].includes(name)) {
      if (name === 'tojson') fail();
      const value = this.evaluate(node.operand, environment) as Runtime & { promptSafe?: boolean };
      if (name === 'safe') { value.promptSafe = true; return value; }
      if (name === 'string') return runtime(display(value));
      if ((name === 'length' || name === 'count') && value.type === 'StringValue') return runtime([...String(value.value)].length);
      if (!['escape', 'e', 'forceescape'].includes(name)) return undefined;
      if (name !== 'forceescape' && value.promptSafe) return value;
      const escaped = runtime(display(value).replace(/[&<>"'/]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;', '/': '&#x2f;' })[char]!)) as Runtime & { promptSafe?: boolean };
      escaped.promptSafe = true; return escaped;
    }
    return undefined;
  }
  override evaluate(statement: Parameters<Interpreter['evaluate']>[0], environment: Environment): Runtime {
    if (--this.fuel < 0) fail();
    const node = statement as Value;
    const allows = node?.type === 'TestExpression' && ['defined', 'undefined'].includes(node.test?.value)
      || node?.type === 'FilterExpression' && ['default', 'd'].includes(node.filter?.value ?? node.filter?.callee?.value);
    if (allows) this.allowUndefined++;
    const previous = this.allowUndefined;
    if (node?.type === 'MemberExpression') this.allowUndefined = 0;
    let result: Runtime;
    try { result = node?.type === 'FilterExpression' ? this.filter(node, environment) ?? super.evaluate(statement, environment) : super.evaluate(statement, environment); }
    finally { this.allowUndefined = previous; if (allows) this.allowUndefined--; }
    if (result.type === 'UndefinedValue' && !previous) fail();
    if (result.type === 'StringValue' && encoder.encode(String(result.value)).length > maxTextBytes) fail();
    if (node?.type === 'ObjectLiteral' && result.type === 'ObjectValue') (result as Value).value = new Map([...(result.value as Map<string, Runtime>).entries()].sort(([a], [b]) => compareJsonKeys(a, b)));
    return result;
  }
}
function validateProgram(node: Value): void {
  if (!node || typeof node !== 'object') return;
  if (['Macro', 'CallStatement', 'Break', 'Continue'].includes(node.type)) fail('prompt_registry_invalid', 503);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) { for (const child of value) validateProgram(child); }
    else if (value && typeof value === 'object') validateProgram(value);
  }
}
function dictBuiltin(args: Runtime[]): Runtime {
  const positional = args.filter(arg => arg.type !== 'KeywordArgumentsValue');
  if (positional.length > 1) fail();
  const values = new Map<string, Runtime>();
  for (const arg of args) {
    if (arg.type === 'ObjectValue' || arg.type === 'KeywordArgumentsValue') for (const [key, value] of arg.value as Map<string, Runtime>) values.set(key, value);
    else if (arg.type === 'ArrayValue') for (const pair of arg.value as Runtime[]) {
      if (pair.type !== 'ArrayValue' && pair.type !== 'TupleValue' || (pair.value as Runtime[]).length !== 2) fail();
      const [key, value] = pair.value as Runtime[]; values.set(display(key), value);
    } else fail();
  }
  const result = runtime({}); (result as Value).value = new Map([...values].sort(([a], [b]) => compareJsonKeys(a, b))); return result;
}
function render(source: unknown, values: Record<string, string>): string {
  if (typeof source !== 'string' || encoder.encode(source).length > maxTextBytes) fail('prompt_registry_invalid', 503);
  let program: ReturnType<typeof parse>;
  try { program = parse(tokenize(source as string, { lstrip_blocks: false, trim_blocks: false })); } catch { return fail('prompt_registry_invalid', 503); }
  validateProgram(program);
  const environment = new Environment();
  for (const [key, value] of Object.entries({ true: true, false: false, none: null, True: true, False: false, None: null })) environment.set(key, value);
  environment.set('range', (...args: number[]): number[] => {
    const [start, stop, step] = args.length === 1 ? [0, args[0], 1] : [args[0], args[1], args[2] ?? 1];
    if (!step || args.some(arg => !Number.isInteger(arg))) return fail();
    const length = Math.max(0, Math.ceil((stop - start) / step));
    if (length > 100000) return fail();
    return Array.from({ length }, (_, index) => start + index * step);
  });
  const dict = environment.set('dict', () => ({}));
  (dict as Value).value = dictBuiltin;
  for (const [key, value] of Object.entries(values)) {
    if (['true', 'false', 'none', 'True', 'False', 'None'].includes(key)) continue;
    environment.setVariable(key, new Environment().set(key, value));
  }
  try {
    const result = new PromptInterpreter(environment).run(program);
    const text = String(result.value);
    if (encoder.encode(text).length > maxTextBytes) fail();
    return text;
  } catch { return fail(); }
}
function part(raw: unknown): void {
  if (!record(raw)) fail();
  const value = raw as Record<string, any>;
  if (Object.hasOwn(value, 'prompt_cache_breakpoint')) {
    const breakpoint = value.prompt_cache_breakpoint;
    if (!record(breakpoint) || Object.keys(breakpoint).some(key => key !== 'mode') || breakpoint.mode !== 'explicit') fail();
  }
  if (value.type === 'input_text') {
    only(value, ['type', 'text', 'prompt_cache_breakpoint'], 'invalid_prompt_variables', 400);
    if (typeof value.text !== 'string' || encoder.encode(value.text).length > maxTextBytes) fail();
    return;
  }
  const image = value.type === 'input_image';
  if (!image && value.type !== 'input_file') fail();
  only(value, image ? ['type', 'detail', 'file_id', 'image_url', 'prompt_cache_breakpoint'] : ['type', 'detail', 'file_id', 'file_data', 'file_url', 'filename', 'prompt_cache_breakpoint'], 'invalid_prompt_variables', 400);
  const sources = image ? ['file_id', 'image_url'] : ['file_id', 'file_data', 'file_url'];
  if (sources.filter(key => value[key] != null).length !== 1 || sources.some(key => value[key] != null && typeof value[key] !== 'string') || value.detail != null && !['auto', 'low', 'high', 'original'].includes(value.detail) || value.filename != null && (typeof value.filename !== 'string' || encoder.encode(value.filename).length > 512)) fail();
}
function stable(value: Value): string { return canonicalJson(value); }

export async function resolvePrompt(env: Env, owner: string, request: Value): Promise<ResolvedPrompt | undefined> {
  if (request.prompt == null) return undefined;
  if (typeof env.PROMPT_REGISTRY_JSON !== 'string') fail('prompt_registry_unconfigured', 503);
  const configured = env.PROMPT_REGISTRY_JSON as string;
  if (encoder.encode(configured).length > 1024 * 1024) fail('prompt_registry_invalid', 503);
  const reference = request.prompt;
  only(reference, ['id', 'version', 'variables'], 'invalid_prompt_variables', 400);
  if (typeof reference.id !== 'string' || reference.version != null && typeof reference.version !== 'string' || reference.variables != null && !record(reference.variables)) fail();
  let registry: Value;
  try { registry = parseJson<any>(configured); } catch { return fail('prompt_registry_invalid', 503); }
  only(registry, ['format', 'prompts']);
  if (registry.format !== 1 || !Array.isArray(registry.prompts) || registry.prompts.length > 256) fail('prompt_registry_invalid', 503);
  const identities = new Set<string>();
  for (const prompt of registry.prompts) {
    only(prompt, ['owner', 'id', 'current', 'versions']);
    const identity = stringifyJson([prompt.owner, prompt.id]);
    if (typeof prompt.owner !== 'string' || !prompt.owner || !name(prompt.id) || typeof prompt.current !== 'string' || !record(prompt.versions) || Object.keys(prompt.versions).length > 64 || !Object.hasOwn(prompt.versions, prompt.current) || Object.keys(prompt.versions).some(v => !name(v)) || identities.has(identity)) fail('prompt_registry_invalid', 503);
    identities.add(identity);
    for (const template of Object.values(prompt.versions)) {
      only(template, ['instructions', 'input', 'variables']);
      if (template.instructions != null && typeof template.instructions !== 'string' || Object.hasOwn(template, 'input') && !Array.isArray(template.input) || Object.hasOwn(template, 'variables') && (!record(template.variables) || Object.values(template.variables).some(k => !['text', 'image', 'file'].includes(String(k))))) fail('prompt_registry_invalid', 503);
      for (const message of template.input ?? []) {
        only(message, ['role', 'content']);
        if (typeof message.role !== 'string' || !Array.isArray(message.content)) fail('prompt_registry_invalid', 503);
        for (const piece of message.content) {
          only(piece, piece?.type === 'input_text' ? ['type', 'text'] : ['type', 'name']);
          if (piece.type === 'input_text' ? typeof piece.text !== 'string' : piece.type !== 'variable' || typeof piece.name !== 'string') fail('prompt_registry_invalid', 503);
        }
      }
    }
  }
  const prompt = registry.prompts.find((p: Value) => p.owner === owner && p.id === reference.id);
  if (!prompt) fail('prompt_not_found', 404);
  const version = reference.version ?? prompt.current;
  if (!Object.hasOwn(prompt.versions, version)) fail('prompt_not_found', 404);
  const template = prompt.versions[version], variables = template.variables ?? {}, values = reference.variables ?? {};
  if (Object.keys(variables).length > 128 || Object.keys(variables).some(v => !name(v)) || Object.keys(variables).length !== Object.keys(values).length || Object.keys(values).some(v => !Object.hasOwn(variables, v))) fail();
  const text: Record<string, string> = {};
  for (const [key, kind] of Object.entries(variables)) {
    const value = values[key];
    if (kind === 'text' && typeof value === 'string') {
      if (encoder.encode(value).length > maxTextBytes) fail();
      text[key] = value;
      continue;
    }
    if (!record(value) || value.type !== ({ text: 'input_text', image: 'input_image', file: 'input_file' } as Record<string, string>)[String(kind)]) fail();
    part(value);
    if (value.type === 'input_text' && !Object.hasOwn(value, 'prompt_cache_breakpoint')) text[key] = value.text;
  }
  const instructions = template.instructions == null ? null : render(template.instructions, text);
  if ((template.input ?? []).length > 128) fail('prompt_registry_invalid', 503);
  const input = (template.input ?? []).map((message: Value) => {
    if (!['user', 'assistant', 'system', 'developer'].includes(message.role) || message.content.length > 128) fail('prompt_registry_invalid', 503);
    return { role: message.role, content: message.content.map((piece: Value) => {
      const value = piece.type === 'input_text' ? { type: 'input_text', text: render(piece.text, text) } : typeof values[piece.name] === 'string' ? { type: 'input_text', text: values[piece.name] } : cloneJson(values[piece.name]);
      part(value);
      return value;
    }) };
  });
  const bytes = stable({ instructions, input });
  if (encoder.encode(bytes).length > 1024 * 1024) fail();
  return { id: prompt.id, version, digest: await sha256hex(bytes), instructions, input };
}
export function applyPrompt(resolved: ResolvedPrompt, raw: Value): Value {
  const effective = { ...raw };
  copyNumberSources(raw, effective);
  delete effective.prompt;
  if (effective.instructions == null) effective.instructions = resolved.instructions;
  if (raw.input != null && typeof raw.input !== 'string' && !Array.isArray(raw.input)) fail();
  effective.input = [...cloneJson(resolved.input), ...(typeof raw.input === 'string' ? [{ role: 'user', content: raw.input }] : raw.input ?? [])];
  return effective;
}
export function publicPrompt(resolved: ResolvedPrompt, raw: Value): Value { return { ...raw, version: resolved.version }; }
