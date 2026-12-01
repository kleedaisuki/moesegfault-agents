interface Source { source?: string }
type Container = Record<string, unknown> | unknown[];
const numberSources = new WeakMap<object, Map<string, string>>();
const numeric = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

export function parseJson<T = unknown>(wire: string): T {
  const parse = JSON.parse as (text: string, reviver: (this: Container, key: string, value: unknown, context?: Source) => unknown) => unknown;
  return parse(wire,function(key,value,context) {
    if (typeof value === 'number' && context?.source) {
      let sources=numberSources.get(this);if(!sources){sources=new Map();numberSources.set(this,sources);}
      sources.set(key,context.source);
    }
    return value;
  }) as T;
}

export function numberSource(container: object, key: string | number): string | undefined {
  const source=numberSources.get(container)?.get(String(key));
  const value=(container as Record<string,unknown>)[String(key)];
  return source && typeof value==='number' && Object.is(Number(source),value) ? source : undefined;
}

export function copyNumberSources(source: object, target: object): void {
  const sources=numberSources.get(source);
  if(sources)numberSources.set(target,new Map(sources));
}

export function cloneJson<T>(value: T): T {
  if(value===null||typeof value!=='object')return value;
  const clone: object=Array.isArray(value) ? value.map(item=>cloneJson(item)) : Object.fromEntries(Object.entries(value).map(([key,item])=>[key,cloneJson(item)]));
  copyNumberSources(value,clone);
  return clone as T;
}

function serialize(value: unknown, canonical: boolean, parent?: object, key?: string): string | undefined {
  if(value===null)return 'null';
  if(typeof value==='number')return parent && key!==undefined ? numberSource(parent,key) ?? JSON.stringify(value) : JSON.stringify(value);
  if(typeof value==='bigint')return JSON.stringify(value.toString());
  if(typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return `[${value.map((item,index)=>serialize(item,canonical,value,String(index)) ?? 'null').join(',')}]`;
  const json=(value as {toJSON?:()=>unknown}).toJSON;if(typeof json==='function')return serialize(json.call(value),canonical);
  const keys=Object.keys(value);if(canonical)keys.sort(compareJsonKeys);
  const entries:string[]=[];
  for(const key of keys){const encoded=serialize((value as Record<string,unknown>)[key],canonical,value,key);if(encoded!==undefined)entries.push(`${JSON.stringify(key)}:${encoded}`);}
  return `{${entries.join(',')}}`;
}
export function stringifyJson(value: unknown): string {return serialize(value,false) ?? 'null';}
export function canonicalJson(value: unknown): string {return serialize(value,true) ?? 'null';}

export function recipeNumber(value: number, source: string | undefined, python: boolean): string {
  if(Object.is(value,-0))return '-0.0';
  if(!source||!numeric.test(source))source=String(value);
  if(!/[.eE]/.test(source)) {
    const integer=BigInt(source);
    if(integer>=-9223372036854775808n&&integer<=18446744073709551615n)return source;
  }
  const magnitude=Math.abs(value);
  let text=magnitude!==0&&(magnitude>=1e16||magnitude<1e-5) ? value.toExponential() : String(value);
  if(!text.includes('.')&&!text.includes('e'))text+='.0';
  if(python&&magnitude!==0&&magnitude<1e-4)text=value.toExponential();
  return python ? text.replace(/e-([0-9])$/,'e-0$1') : text;
}

export function compareJsonKeys(left: string, right: string): number {
  let a = 0, b = 0;
  while (a < left.length && b < right.length) {
    const x = left.codePointAt(a)!, y = right.codePointAt(b)!;
    if (x !== y) return x < y ? -1 : 1;
    a += x > 65535 ? 2 : 1; b += y > 65535 ? 2 : 1;
  }
  return a < left.length ? 1 : b < right.length ? -1 : 0;
}

export function stringifyJsonMember(container: object, key: string | number): string {
  return serialize((container as Record<string, unknown>)[String(key)], false, container, String(key)) ?? 'null';
}
