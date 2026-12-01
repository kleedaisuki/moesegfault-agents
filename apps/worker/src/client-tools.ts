import { Validator, type Schema, type SchemaDraft } from '../vendor/cfworker/index.js';
import type { Model, Value } from './provider.js';
import { cloneJson, copyNumberSources, numberSource, parseJson, stringifyJson } from './json.js';
import { expandedNumberDigits, integerNumber, compareNumbers } from './schema-numbers.js';
import { schemaPattern } from './schema-pattern.js';
import { clientGrammar } from './tool-grammar.js';
import { encoder, HttpError } from './util.js';

type ObjectValue = Record<string, any>;
type ClientFamily = 'computer' | 'local_shell' | 'shell' | 'apply_patch';
type JsonSchema = Schema | boolean;

const MAX_TEXT = 1024 * 1024;
const MAX_CUSTOM = 64 * 1024;
const families = new Map<string, ClientFamily>([
  ['computer', 'computer'], ['computer_use', 'computer'], ['computer_use_preview', 'computer'],
  ['local_shell', 'local_shell'], ['shell', 'shell'], ['apply_patch', 'apply_patch'],
]);
const clientFamilies: ReadonlySet<string> = new Set(['computer', 'local_shell', 'shell', 'apply_patch']);

function fail(code: string, status = 400): never {
  throw new HttpError(status, code, code.replaceAll('_', ' '));
}

const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const size = (text: string): number => encoder.encode(text).length;
const familyOf = (type: unknown): ClientFamily | undefined => {
  if (typeof type !== 'string' || !type.endsWith('_call')) return undefined;
  const family = type.slice(0, -5);
  return clientFamilies.has(family) ? family as ClientFamily : undefined;
};
const familyResult = (type: unknown): ClientFamily | undefined => typeof type === 'string' && type.endsWith('_call_output') ? familyOf(type.slice(0, -7)) : undefined;
const familyDeclaration = (tool: Value): ClientFamily | undefined => tool.type === 'shell' && tool.environment?.type !== 'local' ? undefined : families.get(tool.type);
const namePattern = /^[A-Za-z0-9_-]{1,256}$/;
const selectableKinds = new Set([
  'file_search', 'web_search', 'web_search_preview', 'web_search_preview_2025_03_11',
  'computer', 'computer_use', 'computer_use_preview', 'code_interpreter', 'image_generation',
  'programmatic_tool_calling', 'apply_patch', 'shell', 'tool_search',
]);
const referenceKeys = ['$ref', '$recursiveRef', '$dynamicRef'];
const schemaSingle = ['additionalProperties', 'unevaluatedProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'additionalItems', 'unevaluatedItems', 'contentSchema'];
const schemaMaps = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies'];
const schemaLists = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const schemaDrafts = new Map<string, SchemaDraft>([
  ['http://json-schema.org/draft-04/schema', '4'], ['http://json-schema.org/draft-07/schema', '7'],
  ['https://json-schema.org/draft/2019-09/schema', '2019-09'], ['https://json-schema.org/draft/2020-12/schema', '2020-12'],
]);

function text(value: unknown, max = MAX_TEXT, code = 'invalid_client_tool_text', status = 400): asserts value is string {
  if (typeof value !== 'string' || size(value) > max) fail(code, status);
}

function fields(value: unknown, allowed: readonly string[], status = 400): asserts value is ObjectValue {
  if (!object(value)) fail('invalid_client_tool_object', status);
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('unknown_client_tool_field', status);
}

function select(value: ObjectValue, names: readonly string[]): ObjectValue {
  const result = Object.fromEntries(names.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
  copyNumberSources(value, result);
  return result;
}

function list(value: unknown, max: number, status: number): any[] {
  if (!Array.isArray(value) || value.length > max) fail('invalid_client_tool_array', status);
  return value;
}

function strings(value: unknown, max: number, status: number): void {
  for (const item of list(value, max, status)) text(item, MAX_TEXT, 'invalid_client_tool_text', status);
}

function optionalText(value: ObjectValue, key: string, max: number, status: number): void {
  if (value[key] != null) text(value[key], max, 'invalid_client_tool_text', status);
}

function limit(value: unknown, status: number): void {
  if (value != null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) fail('invalid_client_tool_limit', status);
}

function coordinates(point: Value, status: number): void {
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) fail('invalid_computer_coordinate', status);
}

function safetyChecks(value: unknown, status: number): ObjectValue[] {
  const seen = new Set<string>();
  return list(value, 128, status).map(check => {
    text(check?.id, 128, 'invalid_computer_safety_checks', status);
    if (seen.has(check.id)) fail('duplicate_computer_safety_check', status);
    seen.add(check.id);
    optionalText(check, 'code', 1024, status);
    optionalText(check, 'message', 16_384, status);
    return select(check, ['id', 'code', 'message']);
  });
}

function computerAction(action: Value, status: number): Value {
  const t = action?.type;
  const selection = ['type'];
  if (['click', 'double_click', 'move', 'scroll'].includes(t)) { coordinates(action, status); selection.push('x', 'y'); }
  switch (t) {
    case 'click':
      if (!['left', 'right', 'wheel', 'back', 'forward'].includes(action.button)) fail('invalid_computer_button', status);
      selection.push('button', 'keys'); break;
    case 'double_click': case 'move': case 'keypress':
      selection.push('keys'); break;
    case 'drag':
      for (const point of list(action.path, 4096, status)) coordinates(point, status);
      selection.push('path', 'keys'); break;
    case 'scroll':
      if (!Number.isFinite(action.scroll_x) || !Number.isFinite(action.scroll_y)) fail('invalid_computer_coordinate', status);
      selection.push('scroll_x', 'scroll_y', 'keys'); break;
    case 'type':
      text(action.text, MAX_TEXT, 'invalid_client_tool_text', status); selection.push('text'); break;
    case 'wait': case 'screenshot': break;
    default: fail('invalid_computer_action', status);
  }
  if (t === 'keypress' || action.keys != null) strings(action.keys, 128, status);
  const projected = select(action, selection);
  if (t === 'double_click') projected.keys ??= null;
  if (t === 'drag') projected.path = action.path.map((point: ObjectValue) => select(point, ['x', 'y']));
  return projected;
}

function projectGeneral(call: ObjectValue, family: ClientFamily): Value {
  const status = 502;
  for (const key of ['id', 'call_id']) {
    text(call[key], 128, 'invalid_client_tool_identity', status);
    if (!call[key]) fail('invalid_client_tool_identity', status);
  }
  if (!['in_progress', 'completed', 'incomplete'].includes(call.status) || (family === 'apply_patch' && call.status === 'incomplete')) fail('invalid_client_tool_status', status);
  const partial = call.status === 'in_progress';
  const result = select(call, ['type', 'id', 'call_id', 'status']);
  if (call.caller != null) {
    if (call.caller.type !== 'direct') fail('invalid_client_tool_caller', status);
    result.caller = { type: 'direct' };
  }
  if (family === 'computer') {
    result.pending_safety_checks = partial && call.pending_safety_checks === undefined ? [] : safetyChecks(call.pending_safety_checks, status);
    if (call.actions !== undefined) result.actions = list(call.actions, 128, status).map(action => computerAction(action, status));
    else if (!partial || call.action !== undefined) result.action = computerAction(call.action, status);
    return result;
  }
  if (family === 'apply_patch') {
    if (partial && call.operation === undefined) return result;
    const operation = call.operation;
    text(operation?.path, 8192, 'invalid_client_tool_text', status);
    if (operation.type === 'create_file' || operation.type === 'update_file') text(operation.diff, MAX_TEXT, 'invalid_client_tool_text', status);
    else if (operation.type !== 'delete_file') fail('invalid_patch_operation', status);
    result.operation = select(operation, ['type', 'path', 'diff']);
    return result;
  }
  if (partial && call.action === undefined) return result;
  const a = call.action;
  if (!object(a)) fail('invalid_client_tool_object', status);
  limit(a.timeout_ms, status);
  if (family === 'shell') {
    strings(a.commands, 128, status);
    limit(a.max_output_length, status);
    result.action = { commands: a.commands, timeout_ms: a.timeout_ms ?? null, max_output_length: a.max_output_length ?? null };
    if (call.environment != null && call.environment.type !== 'local') fail('invalid_client_tool_environment', status);
    result.environment = call.environment == null ? null : { type: 'local' };
    return result;
  }
  if (a.type !== 'exec') fail('invalid_local_shell_action', status);
  strings(a.command, 128, status);
  optionalText(a, 'user', 256, status);
  optionalText(a, 'working_directory', 8192, status);
  if (!object(a.env) || Object.keys(a.env).length > 128) fail('invalid_local_shell_environment', status);
  for (const [key, val] of Object.entries(a.env)) {
    text(key, 128, 'invalid_local_shell_environment', status);
    text(val, MAX_TEXT, 'invalid_client_tool_text', status);
  }
  result.action = select(a, ['type', 'command', 'env', 'timeout_ms', 'user', 'working_directory']);
  return result;
}

function resultId(output: Value): unknown {
  return output.type === 'local_shell_call_output' ? output.id : output.call_id;
}

function validateGeneralResult(output: ObjectValue, family: ClientFamily): void {
  if (output.status != null && !['in_progress', 'completed', 'incomplete', ...(['computer', 'apply_patch'].includes(family) ? ['failed'] : [])].includes(output.status)) fail('invalid_client_tool_status');
  const base = ['type', 'id', 'call_id', 'output', 'status', 'created_by'];
  if (family === 'local_shell') {
    fields(output, ['type', 'id', 'output', 'status']); text(output.output); return;
  }
  if (family === 'apply_patch') {
    fields(output, [...base, 'caller']);
    if (!['completed', 'failed'].includes(output.status)) fail('invalid_patch_outcome');
    optionalText(output, 'output', MAX_TEXT, 400);
    return;
  }
  if (family === 'shell') {
    fields(output, [...base, 'caller', 'max_output_length']);
    limit(output.max_output_length, 400);
    for (const result of list(output.output, 128, 400)) {
      fields(result, ['stdout', 'stderr', 'outcome']);
      text(result.stdout); text(result.stderr);
      if (result.outcome?.type === 'timeout') fields(result.outcome, ['type']);
      else if (result.outcome?.type === 'exit' && Number.isSafeInteger(result.outcome.exit_code)) fields(result.outcome, ['type', 'exit_code']);
      else fail('invalid_shell_outcome');
    }
    return;
  }
  fields(output, [...base, 'acknowledged_safety_checks']);
  fields(output.output, ['type', 'file_id', 'image_url']);
  if (output.output.type !== 'computer_screenshot' || (typeof output.output.file_id === 'string') === (typeof output.output.image_url === 'string')) fail('invalid_computer_screenshot');
  if (output.acknowledged_safety_checks != null) safetyChecks(output.acknowledged_safety_checks, 400);
}

export function isClientCall(item: Value): boolean {
  return ['function_call', 'custom_tool_call'].includes(item?.type) || !!familyOf(item?.type);
}

export function validateClientResults(pending: Value[], input: Value): void {
  const expected = new Map<string, Value>(pending.map(call => [call.call_id, call]));
  const results = Array.isArray(input) ? input.filter(item => ['function_call_output', 'custom_tool_call_output'].includes(item?.type) || familyResult(item?.type)) : [];
  for (const item of results) {
    const id = resultId(item);
    text(id, 128, 'invalid_tool_output');
    const call = expected.get(id);
    if (!call) fail('unexpected_tool_output');
    const family = familyOf(call.type);
    const expectedType = family ? `${family}_call_output` : `${call.type}_output`;
    if (item.type !== expectedType) fail('tool_output_type_mismatch');
    expected.delete(id);
    if (item.caller != null && (item.caller.type !== 'direct' || Object.keys(item.caller).length !== 1)) fail('tool_output_caller_mismatch');
    if (!family) continue;
    validateGeneralResult(item, family);
    if (family !== 'computer') continue;
    const checks = call.pending_safety_checks ?? [], acknowledged = item.acknowledged_safety_checks ?? [];
    const byId = new Map(acknowledged.map((check: ObjectValue) => [check.id, check] as const));
    for (const check of checks) {
      const ack = byId.get(check.id);
      if (!object(ack) || ['code', 'message'].some(key => ack[key] != null && ack[key] !== check[key])) fail('computer_safety_check_not_acknowledged');
      byId.delete(check.id);
    }
    if (byId.size) fail('unexpected_computer_safety_check');
  }
  if (expected.size) fail('client_tool_outputs_required');
}

function inspect(value: unknown, maxDepth: number, maxNodes: number, status: number, rootSource?: string): {nodes:number;digits:number} {
  const pending: [unknown, number, string?][] = [[value, 0, rootSource]];
  let nodes = 0, digits=0;
  while (pending.length) {
    const [entry, depth, source] = pending.pop()!;
    if (++nodes > maxNodes || depth > maxDepth) fail('json_schema_complexity_limit', status);
    if (Array.isArray(entry) || object(entry)) {
      for (const [key,child] of Object.entries(entry)) pending.push([child, depth + 1, numberSource(entry,key)]);
    } else if (typeof entry === 'number') {
      try { digits+=expandedNumberDigits(entry,source); } catch { fail('json_schema_number_limit',status); }
      if(digits>64*1024)fail('json_schema_number_limit',status);
    }
  }
  return {nodes,digits};
}

function schemaChildren(schema: ObjectValue, includeDefinitions: boolean): unknown[] {
  const items = Array.isArray(schema.items) ? schema.items : schema.items === undefined ? [] : [schema.items];
  const children = [...items];
  for (const field of schemaSingle) if (Object.hasOwn(schema, field)) children.push(schema[field]);
  for (const field of schemaLists) if (Object.hasOwn(schema, field)) {
    if (!Array.isArray(schema[field]) || schema[field].length === 0) fail('invalid_json_schema');
    children.push(...schema[field]);
  }
  for (const field of [...schemaMaps, ...(includeDefinitions ? ['$defs', 'definitions'] : [])]) if (Object.hasOwn(schema, field)) {
    if (!object(schema[field])) fail('invalid_json_schema');
    children.push(...Object.values(schema[field]).filter(entry => field !== 'dependencies' || !Array.isArray(entry)));
  }
  return children;
}

function localReference(root: unknown, anchors: Map<string, ObjectValue>, reference: unknown): unknown {
  if (typeof reference !== 'string' || !reference.startsWith('#')) fail('external_json_schema_resource');
  let fragment: string;
  try { fragment = decodeURIComponent(reference.slice(1)); } catch { return fail('invalid_json_schema_reference'); }
  if (!fragment) return root;
  if (!fragment.startsWith('/')) {
    if (!anchors.has(fragment)) fail('invalid_json_schema_reference');
    return anchors.get(fragment);
  }
  let target: unknown = root;
  for (const token of fragment.slice(1).split('/')) {
    const part = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!(object(target) || Array.isArray(target)) || !Object.hasOwn(target, part)) fail('invalid_json_schema_reference');
    target = (target as ObjectValue)[part];
  }
  return target;
}

type SchemaBudget = { bytes: number; applications: number; patterns: number; digits:number };
const budget = (): SchemaBudget => ({ bytes: 4 * MAX_CUSTOM, applications: 4096, patterns: 32, digits:256*1024 });

function validateSchema(schema: unknown, remaining: SchemaBudget): { bytes: number; cost: number; draft: SchemaDraft } {
  if (!object(schema) && typeof schema !== 'boolean') fail('invalid_json_schema');
  const {digits}=inspect(schema, 32, 8192, 400);
  if(digits>remaining.digits)fail('json_schema_number_limit');
  const bytes = size(stringifyJson(schema));
  if (bytes > MAX_CUSTOM || bytes > remaining.bytes) fail('json_schema_byte_limit');
  const anchors = new Map<string, ObjectValue>();
  const pending: unknown[] = [schema], seen = new Set<unknown>();
  let draft: SchemaDraft = '2020-12', countPatterns = 0;
  while (pending.length) {
    const node = pending.pop();
    if (seen.has(node) || typeof node === 'boolean') continue;
    seen.add(node);
    if (!object(node)) fail('invalid_json_schema');
    if (node !== schema && ('$id' in node || 'id' in node)) fail('nested_json_schema_resource');
    const patterns = [...(Object.hasOwn(node, 'pattern') ? [node.pattern] : []), ...Object.keys(object(node.patternProperties) ? node.patternProperties : {})];
    countPatterns += patterns.length;
    if (countPatterns > remaining.patterns) fail('json_schema_pattern_limit');
    for (const pattern of patterns) {
      if (typeof pattern !== 'string') fail('invalid_json_schema');
      try { schemaPattern(pattern); } catch { fail('invalid_json_schema_pattern'); }
    }
    if ('$schema' in node) {
      const name = typeof node.$schema === 'string' ? node.$schema.replace(/#$/, '') : '';
      if (!schemaDrafts.has(name)) fail('invalid_json_schema');
      if (node === schema) draft = schemaDrafts.get(name)!;
    }
    for (const key of ['$anchor', '$dynamicAnchor']) {
      if (!Object.hasOwn(node, key)) continue;
      const name = node[key];
      if (typeof name !== 'string' || !name ||
          (anchors.has(name) && anchors.get(name) !== node)) fail('invalid_json_schema_anchor');
      anchors.set(name, node);
    }
    if ('type' in node) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.length || new Set(types).size !== types.length || types.some(type => !['null', 'boolean', 'object', 'array', 'number', 'string', 'integer'].includes(type))) fail('invalid_json_schema');
    }
    if ('required' in node && (!Array.isArray(node.required) || node.required.some((key: unknown) => typeof key !== 'string') || new Set(node.required).size !== node.required.length)) fail('invalid_json_schema');
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains']) {
      if (Object.hasOwn(node, key) && (typeof node[key]!=='number' || !integerNumber(node[key],numberSource(node,key)) || compareNumbers(node[key],0,numberSource(node,key))<0)) fail('invalid_json_schema');
    }
    for(const key of ['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf']) {
      if(!Object.hasOwn(node,key))continue;
      if(draft==='4'&&key.startsWith('exclusive')){if(typeof node[key]!=='boolean')fail('invalid_json_schema');continue;}
      if(typeof node[key]!=='number'||(key==='multipleOf'&&compareNumbers(node[key],0,numberSource(node,key))<=0))fail('invalid_json_schema');
    }
    pending.push(...schemaChildren(node, true));
  }

  const active = new Set<unknown>(), costs = new Map<unknown, number>();
  function visit(node: unknown, depth: number): number {
    if (depth > 64 || active.has(node)) fail('invalid_json_schema_reference');
    if (typeof node === 'boolean') return 1;
    if (!object(node) || !seen.has(node)) fail('invalid_json_schema_reference');
    const cached = costs.get(node);
    if (cached !== undefined) return cached;
    active.add(node);
    const dependencies = schemaChildren(node, false);
    for (const key of referenceKeys) if (Object.hasOwn(node, key)) dependencies.push(localReference(schema, anchors, node[key]));
    let total = 1;
    for (const child of dependencies) {
      total += visit(child, depth + 1);
      if (total > remaining.applications) fail('json_schema_application_limit');
    }
    active.delete(node); costs.set(node, total);
    return total;
  }
  let cost = Math.max(visit(schema, 0), seen.size);
  for (const entry of seen) cost = Math.max(cost, visit(entry, 0));
  if (cost > remaining.applications) fail('json_schema_application_limit');
  remaining.bytes -= bytes; remaining.applications -= cost; remaining.patterns -= countPatterns; remaining.digits-=digits;
  try { new Validator(cloneJson(schema) as JsonSchema, draft, true); }
  catch { fail('invalid_json_schema'); }
  return { bytes, cost, draft };
}

export function validateToolSchema(schema: unknown): void {
  validateSchema(schema, budget());
}

export function validateToolInstance(schema: unknown, instance: unknown, wire?:string): boolean {
  const { cost, draft } = validateSchema(schema, budget());
  const source=wire&&typeof instance==='number'?numberSource(parseJson<{value:number}>(`{"value":${wire}}`),'value'):undefined;
  const {nodes,digits} = inspect(instance, 64, 65_536, 502, source);
  const bytes = size(source ?? stringifyJson(instance));
  if (bytes > MAX_TEXT || nodes * cost > 1_000_000 || (bytes + digits) * cost > 64 * MAX_TEXT) fail('json_schema_validation_work_limit', 502);
  try { return new Validator(cloneJson(schema) as JsonSchema, draft, true).validate(instance,source).valid; }
  catch { return false; }
}

type Declaration = { tool: Value; namespace?: string; name?: string };

function declarations(tools: Value): Declaration[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) fail('invalid_tool_declaration');
  const output: Declaration[] = [];
  let count = 0;
  function walk(nodes: Value[], scope: string[], depth: number): void {
    if (depth > 8 || (count += nodes.length) > 128) fail('tool_declaration_limit');
    for (const tool of nodes) {
      if (!object(tool) || typeof tool.type !== 'string') fail('invalid_tool_declaration');
      if (tool.type === 'namespace') {
        if (typeof tool.name !== 'string' || !namePattern.test(tool.name) || !Array.isArray(tool.tools)) fail('invalid_tool_namespace');
        walk(tool.tools, [...scope, tool.name], depth + 1);
      } else output.push({ tool, name: tool.name ?? tool.function?.name, namespace: scope.length ? scope.join('.') : undefined });
    }
  }
  walk(tools, [], 0);
  return output;
}

function customFormat(tool: Value): Value {
  if (!Object.hasOwn(tool, 'format')) return { type: 'text' };
  const f = tool.format;
  if (f?.type === 'text') fields(f, ['type']);
  else if (f?.type === 'grammar') {
    fields(f, ['type', 'syntax', 'definition']);
    if (!['regex', 'lark'].includes(f.syntax) || typeof f.definition !== 'string' || !f.definition.trim() || f.definition.includes('\0') || size(f.definition) > MAX_CUSTOM) fail('invalid_custom_tool_grammar');
    clientGrammar(f.syntax, f.definition);
  } else fail('invalid_custom_tool_format');
  return f;
}

function validateChoiceShape(choice: Value, subset = false): void {
  if (!subset && (choice === 'none' || choice === 'auto' || choice === 'required')) return;
  if (!object(choice) || typeof choice.type !== 'string') fail('invalid_tool_choice');
  if (choice.type === 'allowed_tools') {
    if (subset) fail('invalid_tool_choice');
    fields(choice, ['type', 'mode', 'tools']);
    if (!['auto', 'required'].includes(choice.mode) || !Array.isArray(choice.tools) || !choice.tools.length || choice.tools.length > 128) fail('invalid_tool_choice');
    for (const target of choice.tools) validateChoiceShape(target, true);
    return;
  }
  if (choice.type === 'function' || choice.type === 'custom') {
    fields(choice, ['type', 'name', 'namespace']);
    if (typeof choice.name !== 'string' || !namePattern.test(choice.name) || choice.name.startsWith('__agents_')) fail('invalid_tool_choice');
    if (choice.namespace != null && (typeof choice.namespace !== 'string' || !namePattern.test(choice.namespace))) fail('invalid_tool_choice');
    return;
  }
  if (choice.type === 'mcp') {
    fields(choice, ['type', 'server_label', 'name']);
    if (typeof choice.server_label !== 'string' || !namePattern.test(choice.server_label)) fail('invalid_tool_choice');
    optionalText(choice, 'name', 256, 400);
    return;
  }
  if (!selectableKinds.has(choice.type)) fail('invalid_tool_choice');
  fields(choice, ['type']);
}

function choiceMatches(choice: Value, item: Value): boolean {
  if (choice.type === 'function' || choice.type === 'custom') {
    const type = choice.type === 'custom' ? 'custom_tool_call' : 'function_call';
    return (item.type === type || item.type === choice.type) && item.name === choice.name
      && (item.namespace ?? null) === (choice.namespace ?? null);
  }
  const family = families.get(choice.type);
  if (family) return familyOf(item.type) === family || families.get(item.type) === family;
  if (choice.type === 'mcp') return ['mcp', 'mcp_call'].includes(item.type)
    && item.server_label === choice.server_label && (choice.name == null || item.name === choice.name);
  return item.type === choice.type || item.type === `${choice.type}_call`;
}

export function validateChoiceOutput(request: Value, items: Value[], options: {
  firstModelRound: boolean; incomplete: boolean; resolve?: (item: Value) => Value;
}): void {
  const calls = items.filter(item => isClientCall(item) || ['mcp_call', 'tool_search_call', 'file_search_call', 'web_search_call', 'code_interpreter_call', 'image_generation_call'].includes(item?.type));
  if (request.parallel_tool_calls === false && calls.length > 1) fail('provider_parallel_tool_policy_violation', 502);
  const ids = new Set<string>();
  for (const call of calls) {
    const id = call.call_id ?? call.id;
    if (typeof id !== 'string' || !id) fail('invalid_native_tool_call', 502);
    if (ids.has(id)) fail('duplicate_native_call_id', 502);
    ids.add(id);
  }
  const choice = request.tool_choice;
  if (choice === 'none' && calls.length) fail('provider_tool_choice_policy_violation', 502);
  const resolved = calls.map(call => options.resolve?.(call) ?? call);
  if (choice?.type === 'allowed_tools' && resolved.some(item => !choice.tools.some((target: Value) => choiceMatches(target, item)))) fail('provider_tool_choice_policy_violation', 502);
  if (!options.firstModelRound || options.incomplete || items.some(item => item?.content?.some?.((part: Value) => part.type === 'refusal'))) return;
  if (choice === 'required' || (choice?.type === 'allowed_tools' && choice.mode === 'required')) {
    if (!calls.length) fail('provider_tool_choice_policy_violation', 502);
  }
  if (choice?.type === 'function' || choice?.type === 'custom' || families.has(choice?.type)) {
    if (!resolved.length || resolved.some(item => !choiceMatches(choice, item))) fail('provider_tool_choice_policy_violation', 502);
  }
}

export function validateClientRequest(request: Value): void {
  if (request.tool_choice != null) validateChoiceShape(request.tool_choice);
  const remaining = budget();
  const names = new Set<string>();
  for (const { tool, name, namespace } of declarations(request.tools)) {
    if (familyDeclaration(tool) && tool.allowed_callers?.includes?.('programmatic')) fail('client_programmatic_calls_require_registry');
    if (!['function', 'custom'].includes(tool.type)) continue;
    if (typeof name !== 'string' || !namePattern.test(name) || name.startsWith('__agents_')) fail('invalid_tool_declaration');
    const key = `${namespace ?? ''}\0${name}`;
    if (names.has(key)) fail('duplicate_tool_declaration');
    names.add(key);
    if (tool.type === 'custom') { customFormat(tool); continue; }
    const schema = tool.parameters ?? tool.function?.parameters;
    if (schema !== undefined) validateSchema(schema, remaining);
  }
  if (request.text?.format?.type === 'json_schema') validateSchema(request.text.format.schema, remaining);
  if (Array.isArray(request.input)) for (const item of request.input) {
    const family = familyResult(item?.type);
    if (!family) continue;
    const identifier = resultId(item);
    text(identifier, 128, 'invalid_tool_output');
    if (!identifier) fail('invalid_tool_output');
    validateGeneralResult(item, family);
  }
}

export function validateClientProvider(request: Value, model: Model, protocol: string): void {
  for (const { tool, namespace } of declarations(request.tools)) {
    if (familyDeclaration(tool) && (model.provider !== 'byok' || protocol !== 'responses')) fail('client_tool_requires_native_responses', 422);
    if (tool.type === 'custom' && protocol !== 'responses') fail('custom_tools_require_native_responses', 422);
    if (namespace && protocol !== 'responses') fail('tool_namespace_requires_native_responses', 422);
  }
  if (Array.isArray(request.input) && protocol !== 'responses' && request.input.some((item: Value) => familyOf(item?.type) || familyResult(item?.type) || ['custom_tool_call', 'custom_tool_call_output'].includes(item?.type))) fail('client_tool_requires_native_responses', 422);
}

export function projectClientOutput(item: Value, tools: Value[]): Value {
  const family = familyOf(item?.type);
  if (family) {
    if (!declarations(tools).some(({ tool }) => familyDeclaration(tool) === family && (tool.allowed_callers == null || (Array.isArray(tool.allowed_callers) && tool.allowed_callers.includes('direct'))))) fail('undeclared_client_tool_call', 502);
    return projectGeneral(item, family);
  }
  if (item?.type !== 'function_call' && item?.type !== 'custom_tool_call') return item;
  const declaration = declarations(tools).find(({ tool, name, namespace }) => name === item.name && namespace === (item.namespace ?? undefined) && tool.type === (item.type === 'function_call' ? 'function' : 'custom'))?.tool;
  if (item.type === 'custom_tool_call') {
    if (!declaration) fail('undeclared_client_tool_call', 502);
    text(item.input, MAX_CUSTOM, 'custom_tool_input_limit', 502);
    const format = customFormat(declaration);
    if (format.type === 'grammar' && !clientGrammar(format.syntax, format.definition).accepts(item.input)) fail('custom_tool_input_invalid', 502);
    return select(item, ['type', 'id', 'call_id', 'name', 'namespace', 'input', 'status', 'caller', 'async']);
  }
  if (!declaration) {
    if (typeof item.name === 'string' && item.name.startsWith('__agents_')) fail('undeclared_native_tool_call', 502);
    return item;
  }
  const fn = declaration.function ?? declaration;
  if (fn.strict) {
    const schema = fn.parameters;
    let args: unknown;
    try { args = parseJson(item.arguments); } catch { return fail('invalid_function_arguments', 502); }
    if (schema !== undefined && !validateToolInstance(schema, args,item.arguments)) fail('function_arguments_schema_mismatch', 502);
  }
  return select(item, ['type', 'id', 'call_id', 'name', 'namespace', 'arguments', 'status', 'caller', 'async']);
}

export function validateStructuredOutput(format: Value, items: Value[]): void {
  if (format?.type !== 'json_schema' && format?.type !== 'json_object') return;
  const parts = items.filter(item => item.type === 'message').flatMap(item => item.content ?? []);
  if (parts.some(part => part.type === 'refusal')) return;
  const output = parts.filter(part => part.type === 'output_text').map(part => part.text).join('');
  if (!output && items.some(isClientCall)) return;
  let value: unknown;
  try { value = parseJson(output); } catch { return fail('structured_output_invalid_json', 502); }
  if (format.type === 'json_object' && !object(value)) fail('structured_output_not_object', 502);
  if (format.type === 'json_schema' && !validateToolInstance(format.schema, value,output)) fail('structured_output_schema_mismatch', 502);
}
