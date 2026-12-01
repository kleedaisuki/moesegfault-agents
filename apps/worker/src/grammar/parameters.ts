export interface ParameterExpression { apply(value: bigint): bigint; needsInput: boolean }
export interface ParameterCondition { accepts(value: bigint): boolean; needsInput: boolean }
export interface ParameterReference { start: bigint; width: bigint; mask: bigint }
export const MASK = (1n << 64n) - 1n;
export const fullReference = (): ParameterReference => reference(0, 64);
export function reference(start: number, end: number): ParameterReference {
  return { start: BigInt(start), width: BigInt(end - start), mask: ((1n << BigInt(end - start)) - 1n) << BigInt(start) };
}
export const valueOf = (ref: ParameterReference, value: bigint): bigint => (value & ref.mask) >> ref.start;
export const selfParameter: ParameterExpression = { apply: value => value, needsInput: true };
export const constantParameter = (value: bigint): ParameterExpression => ({ apply: () => value, needsInput: false });
export function updateParameter(kind: string, ref: ParameterReference): ParameterExpression {
  return { needsInput: true, apply: value => kind === 'incr' ? (value & ref.mask) === ref.mask ? value : value + (1n << ref.start) : (value & ref.mask) === 0n ? value : value - (1n << ref.start) };
}
export function bitParameter(kind: string, bits: bigint): ParameterExpression { return { needsInput: true, apply: value => kind === 'bit_and' ? value & bits : value | bits }; }
export function compareParameter(kind: string, ref: ParameterReference, expected: bigint): ParameterCondition {
  return { needsInput: true, accepts: value => {
    let actual = valueOf(ref, value);
    if (kind.startsWith('bit_count_')) { let count = 0n; while (actual) { actual &= actual - 1n; count++; } actual = count; }
    const op = kind.slice(kind.lastIndexOf('_') + 1);
    return op === 'eq' ? actual === expected : op === 'ne' ? actual !== expected : op === 'lt' ? actual < expected : op === 'le' ? actual <= expected : op === 'gt' ? actual > expected : actual >= expected;
  } };
}
