import { numberSource } from './json.js';

interface Decimal { coefficient: bigint; exponent: number }

export function expandedNumberDigits(value: number, source?: string): number {
  const text=source ?? String(value);
  if(!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text))throw new RangeError('Invalid JSON number');
  const parts=text.split(/[eE]/), exponent=Number(parts[1] ?? 0);
  const digits=parts[0]!.replace(/[^0-9]/g,'').length+Math.abs(exponent);
  if(!Number.isSafeInteger(exponent)||digits>4096||!Number.isFinite(digits))throw new RangeError('JSON number exceeds expanded digit limit');
  return digits;
}

function decimal(value: number, source?: string): Decimal {
  expandedNumberDigits(value,source);
  const text=source ?? String(value), [mantissa,power='0']=text.split(/[eE]/);
  const point=mantissa!.indexOf('.');
  return {coefficient:BigInt(mantissa!.replace('.','')),exponent:Number(power)-(point<0?0:mantissa!.length-point-1)};
}

export function compareNumbers(a:number,b:number,aSource?:string,bSource?:string):number {
  const left=decimal(a,aSource),right=decimal(b,bSource),base=Math.min(left.exponent,right.exponent);
  const x=left.coefficient*10n**BigInt(left.exponent-base),y=right.coefficient*10n**BigInt(right.exponent-base);
  return x<y?-1:x>y?1:0;
}
export function integerNumber(value:number,source?:string):boolean {
  const number=decimal(value,source);
  return number.exponent>=0||number.coefficient%10n**BigInt(-number.exponent)===0n;
}
export function multipleNumber(value:number,divisor:number,source?:string,divisorSource?:string):boolean {
  const a=decimal(value,source),b=decimal(divisor,divisorSource);
  if(b.coefficient<=0n)return false;
  const base=Math.min(a.exponent,b.exponent);
  return (a.coefficient*10n**BigInt(a.exponent-base))%(b.coefficient*10n**BigInt(b.exponent-base))===0n;
}
export function numberAtPointer(root:unknown,pointer:string,rootSource?:string):string|undefined {
  if(pointer==='#')return rootSource;
  const parts=pointer.slice(2).split('/').map(part=>decodeURIComponent(part).replace(/~1/g,'/').replace(/~0/g,'~'));
  let parent:any=root;
  for(const part of parts.slice(0,-1)){if(parent===null||typeof parent!=='object')return undefined;parent=parent[part];}
  return parent!==null&&typeof parent==='object'?numberSource(parent,parts.at(-1)!):undefined;
}
