import { RE2JS } from 're2js';

const patterns = new Map<string, RE2JS>();

export function schemaPattern(source: string): RE2JS {
  const cached = patterns.get(source);
  if (cached) return cached;
  const compiled = RE2JS.compile(source);
  if (patterns.size === 32) patterns.delete(patterns.keys().next().value!);
  patterns.set(source, compiled);
  return compiled;
}
