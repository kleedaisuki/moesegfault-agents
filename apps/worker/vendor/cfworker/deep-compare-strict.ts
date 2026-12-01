import { numberSource } from '../../src/json.js';
import { compareNumbers } from '../../src/schema-numbers.js';
export function deepCompareStrict(a: any, b: any, aSource?: string, bSource?: string): boolean {
  const typeofa = typeof a;
  if (typeofa !== typeof b) {
    return false;
  }
  if(typeofa==='number')return compareNumbers(a,b,aSource,bSource)===0;
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) {
    return false;
  }
  if (aIsArray) {
    const length = a.length;
    if (length !== b.length) {
      return false;
    }
    for (let i = 0; i < length; i++) {
      if (!deepCompareStrict(a[i], b[i], numberSource(a,i), numberSource(b,i))) {
        return false;
      }
    }
    return true;
  }
  if (typeofa === 'object') {
    if (!a || !b) {
      return a === b;
    }
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    const length = aKeys.length;
    if (length !== bKeys.length) {
      return false;
    }
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) {
        return false;
      }
      if (!deepCompareStrict(a[k], b[k], numberSource(a,k), numberSource(b,k))) {
        return false;
      }
    }
    return true;
  }
  return a === b;
}
