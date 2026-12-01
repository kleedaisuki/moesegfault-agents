import { RE2JS } from 're2js';
import { Validator, type Schema } from '../../vendor/cfworker/index.js';
import { parseJson, stringifyJson, stringifyJsonMember, copyNumberSources } from '../json.js';
import { invalid, type Atom, type Expression, type SourceGrammar, type Term } from './syntax.js';

type Value = Record<string, any>;
const term = (atom: Atom, min = 1, max = 1): Term => ({ atom, min, max });
const literal = (value: string): Term => term({ kind: 'literal', value });
const named = (value: string): Term => term({ kind: 'name', value });
const pattern = (value: string): Term => term({ kind: 'pattern', value });
const STRING = '"(?:[^"\\\\\\x00-\\x1f\\x7f]|\\\\["\\\\bfnrt]|\\\\u00(?:[01][0-9a-fA-F]|7[fF]))*"';
const NUMBER = '-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?';
const INTEGER = '-?(?:0|[1-9][0-9]*)';
const annotation = new Set(['$anchor','$defs','definitions','$schema','$id','id','$comment','title','description','default','readOnly','writeOnly','examples','deprecated']);
const unimplemented=new Set(['contains','minContains','maxContains','uniqueItems','propertyNames','dependentRequired','dependentSchemas','dependencies','if','then','else','not','unevaluatedProperties','unevaluatedItems','contentSchema','$recursiveRef','$dynamicRef','$recursiveAnchor','$dynamicAnchor']);
const implemented = new Set(['$ref','const','enum','type','properties','additionalProperties','required','patternProperties','minProperties','maxProperties','items','additionalItems','prefixItems','minItems','maxItems','minLength','maxLength','pattern','format','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','allOf','anyOf','oneOf','x-guidance']);

export function jsonSchemaGrammar(root: unknown): SourceGrammar {
  if(root===false)return invalid();
  const options=(root&&typeof root==='object'?(root as Value)['x-guidance']:undefined)??{};
  const optionFields=['item_separator','key_separator','whitespace_flexible','whitespace_pattern','coerce_one_of','lenient','json_allowed_escapes','json_allow_general_unicode_escapes'];
  if(!options||Array.isArray(options)||typeof options!=='object'||Object.keys(options).some(key=>!optionFields.includes(key)))return invalid();
  for(const key of ['whitespace_flexible','coerce_one_of','lenient','json_allow_general_unicode_escapes'])if(options[key]!==undefined&&typeof options[key]!=='boolean')return invalid();
  for(const key of ['item_separator','key_separator','whitespace_pattern','json_allowed_escapes'])if(options[key]!=null&&typeof options[key]!=='string')return invalid();
  if(options.json_allowed_escapes!==undefined&&/[^nrbtf\\"u]/.test(options.json_allowed_escapes))return invalid();
  const comma=():Term=>pattern(options.item_separator??','),colon=():Term=>pattern(options.key_separator??':');
  const definitions = new Map<string, Expression>(), validators = new Map<string, (wire: string) => boolean>();
  const nodes = new Map<unknown, string>();
  let sequence = 0;
  const rule = (expression: Expression): string => { const name = `json${sequence++}`; definitions.set(name, expression); return name; };
  const reference = (value: string): unknown => {
    if(value==='#')return root;
    if(value.startsWith('#')&&!value.startsWith('#/')){const pending:any[]=[root];while(pending.length){const node=pending.pop();if(!node||typeof node!=='object')continue;if(node.$anchor===value.slice(1))return node;pending.push(...Object.values(node));}return invalid();}
    if (!value.startsWith('#/')) return invalid();
    let node: any = root;
    for (const key of value.slice(2).split('/').map(key => key.replaceAll('~1','/').replaceAll('~0','~'))) { if (!node || !Object.hasOwn(node,key)) return invalid(); node = node[key]; }
    return node;
  };
  function build(schema: any): string {
    if (nodes.has(schema)) return nodes.get(schema)!;
    if (schema !== true && schema !== false && (!schema || Array.isArray(schema) || typeof schema !== 'object')) return invalid();
    const name = `json${sequence++}`; nodes.set(schema,name); definitions.set(name, []);
    if (schema === false) return name;
    if (schema === true) schema = {};
    if (!options.lenient&&Object.keys(schema).some(key => unimplemented.has(key))) return invalid();
    if (schema.$ref !== undefined) { if (typeof schema.$ref !== 'string') return invalid(); definitions.set(name, [[named(build(reference(schema.$ref)))]]); return name; }
    for (const [minimum, maximum] of [['minLength','maxLength'],['minItems','maxItems'],['minProperties','maxProperties'],['minimum','maximum']]) if (schema[minimum] !== undefined && schema[maximum] !== undefined && schema[minimum] > schema[maximum]) return name;
    if (schema.multipleOf !== undefined) decimalProfile(schema.multipleOf);
    if (Object.hasOwn(schema,'const')) { const raw=stringifyJsonMember(schema,'const'); if(!constantMatches(schema,raw,schema.const))return name; definitions.set(name, [[named(constant(schema.const,raw))]]); return name; }
    if (schema.enum !== undefined) { if (!Array.isArray(schema.enum)) return invalid(); definitions.set(name, schema.enum.flatMap((value:unknown,index:number)=>{const raw=stringifyJsonMember(schema.enum,index);return constantMatches(schema,raw,value)?[[named(constant(value,raw))]]:[];})); return name; }
    if(schema.oneOf && !options.coerce_one_of)return invalid();
    if (schema.anyOf || schema.oneOf) {
      const choices = schema.anyOf ?? schema.oneOf; if (!Array.isArray(choices)) return invalid();
      const base = Object.fromEntries(Object.entries(schema).filter(([key])=>key!=='anyOf'&&key!=='oneOf'));
      definitions.set(name, choices.map((choice: any) => [named(build(mergeSchemas(base,choice)))])); return name;
    }
    if (schema.allOf) {
      if (!Array.isArray(schema.allOf)) return invalid();
      let merged = Object.fromEntries(Object.entries(schema).filter(([key])=>key!=='allOf'));
      for (const child of schema.allOf) merged = mergeSchemas(merged,child);
      definitions.set(name, [[named(build(merged))]]); return name;
    }
    if(schema.minProperties!==undefined||schema.maxProperties!==undefined)validators.set(name,wire=>!wire.startsWith('{')||propertyCount(normalizeJson(wire,options))>=(schema.minProperties??0)&&propertyCount(normalizeJson(wire,options))<=(schema.maxProperties??Infinity));
    const kinds = schema.type === undefined ? ['null','boolean','number','string','array','object'] : Array.isArray(schema.type) ? schema.type : [schema.type];
    const choices: Expression = [];
    for (const kind of kinds) {
      if (kind === 'null') choices.push([literal('null')]);
      else if (kind === 'boolean') choices.push([pattern('true|false')]);
      else if (kind === 'number' || kind === 'integer') choices.push([term({kind:'json-number',schema:{...schema,type:kind,'x-native-options':options}})]);
      else if (kind === 'string') choices.push([term({kind:'json-string',schema:{...schema,type:kind,'x-native-options':options}})]);
      else if (kind === 'array') choices.push(...array(schema));
      else if (kind === 'object') choices.push(...object(schema));
      else return invalid();
    }
    definitions.set(name,choices); return name;
  }
  function constant(value:any,raw:string):string {
    if(typeof value==='string')return rule([[term({kind:'json-string',schema:{type:'string',const:value,'x-native-options':options}})]]);
    if(typeof value==='number')return rule([[literal(constantNumber(value,raw))]]);
    if(!value||typeof value!=='object')return rule([[literal(raw)]]);
    if(Array.isArray(value))return rule([[literal('['),...value.flatMap((child,index)=>[...(index?[comma()]:[]),named(constant(child,stringifyJsonMember(value,index)))]),literal(']')]]);
    return rule([[literal('{'),...Object.keys(value).flatMap((key,index)=>[...(index?[comma()]:[]),literal(stringifyJson(key)),colon(),named(constant(value[key],stringifyJsonMember(value,key)))]),literal('}')]]);
  }
  function array(schema: Value): Expression {
    const prefix = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : []), itemSchema = Array.isArray(schema.items) ? schema.additionalItems ?? true : schema.items ?? true;
    if (!Array.isArray(prefix)) return invalid();
    const minimum = schema.minItems ?? 0, maximum = schema.maxItems ?? Infinity;
    if (!Number.isSafeInteger(minimum) || minimum < 0 || maximum !== Infinity && (!Number.isSafeInteger(maximum) || maximum < minimum)) return invalid();
    const parts = prefix.slice(0,maximum).map((item: any) => build(item));
    const last = itemSchema === false ? undefined : build(itemSchema);
    const suffix = (index: number): string => {
      const choices: Expression = [];
      if (index >= minimum) choices.push([]);
      if (index < parts.length) choices.push([...(index ? [comma()] : []), named(parts[index]!), named(suffix(index+1))]);
      else if (last && index < maximum) {
        const first = [...(index ? [comma()] : []), named(last)];
        const repeated: Atom = { kind:'group',expression:[[comma(),named(last)]] };
        choices.push([...first,term(repeated,Math.max(0,minimum-index-1),maximum===Infinity?Infinity:maximum-index-1)]);
      }
      return rule(choices);
    };
    return [[literal('['),named(suffix(0)),literal(']')]];
  }
  function object(schema: Value): Expression {
    const properties = schema.properties ?? {}, required = schema.required ?? [];
    if (!properties || Array.isArray(properties) || typeof properties !== 'object' || !Array.isArray(required)) return invalid();
    const keys = [...Object.keys(properties),...required.filter((key: string)=>!Object.hasOwn(properties,key))];
    const requiredCount = keys.filter(key=>required.includes(key)).length, optionalCount=keys.length-requiredCount;
    const minimumExtra=Math.max(0,(schema.minProperties??0)-requiredCount),maximumExtra=schema.maxProperties===undefined?undefined:Math.max(0,schema.maxProperties-requiredCount);
    if(optionalCount>0&&(minimumExtra>0||maximumExtra!==undefined)&&!(minimumExtra<=1&&(maximumExtra??1)===1&&!Object.keys(schema.patternProperties??{}).length&&schema.additionalProperties===false))return invalid();
    const values = keys.map(key=>build(properties[key] ?? schema.additionalProperties ?? true));
    const patterns = Object.entries(schema.patternProperties ?? {}).map(([pattern,child])=>({pattern,value:build(child)}));
    const additional = schema.additionalProperties === false ? undefined : build(schema.additionalProperties ?? true);
    const extraOptions: Expression = [];
    for (const item of patterns) extraOptions.push([term({kind:'json-key',excluded:keys,pattern:item.pattern,options}),colon(),named(item.value)]);
    if (additional) extraOptions.push([term({kind:'json-key',excluded:keys,excludedPatterns:patterns.map(item=>item.pattern),options}),colon(),named(additional)]);
    const extra = extraOptions.length ? rule(extraOptions) : undefined;
    const cache = new Map<string,string>();
    const fields = (index: number, prefixed: boolean): string => {
      const identity = `${index}:${prefixed}`; if(cache.has(identity)) return cache.get(identity)!;
      const name = rule([]); cache.set(identity,name);
      const choices: Expression = [];
      if (index < keys.length) {
        if (!required.includes(keys[index])) choices.push([named(fields(index+1,prefixed))]);
        choices.push([...(prefixed?[comma()]:[]),literal(stringifyJson(keys[index])),colon(),named(values[index]!),named(fields(index+1,true))]);
      } else {
        choices.push([]);
        if(extra) choices.push([...(prefixed?[comma()]:[]),named(extra),term({kind:'group',expression:[[comma(),named(extra)]]},0,Infinity)]);
      }
      definitions.set(name,choices); return name;
    };
    return [[literal('{'),named(fields(0,false)),literal('}')]];
  }
  const start = build(root); definitions.set('start',[[named(start)]]);
  const productive=new Set<string>();let changed=true;const possible=(expression:Expression):boolean=>expression.some(choice=>choice.every(item=>item.min===0||item.atom.kind==='name'?item.min===0||productive.has((item.atom as Extract<Atom,{kind:'name'}>).value):item.atom.kind==='group'?possible(item.atom.expression):true));
  while(changed){changed=false;for(const [name,expression] of definitions)if(!productive.has(name)&&possible(expression)){productive.add(name);changed=true;}}
  if(!productive.has(start))return invalid();
  const validator = new Validator(withoutPropertyCounts(root,options.lenient,options.coerce_one_of) as Schema,'2020-12',true), countValidator=validators.get(start);
  validators.set(start,wire=>{try{return (!countValidator||countValidator(wire))&&validator.validate(parseJson(normalizeJson(wire,options))).valid;}catch{return false;}});
  return { definitions, ignores:options.whitespace_pattern!=null?[[[pattern(options.whitespace_pattern)]]]:options.whitespace_flexible===false?[]:[[[pattern('[ \\t\\r\\n]+')]]], initialSkip:false,ignoreOnce:true,parametric:new Set(),validators };
}
function mergeSchemas(left: any, right: any): Value {
  if (left === false || right === false) return { enum: [] };
  if (left === true) left = {}; if (right === true) right = {};
  const result = {...left,...right};
  if(left.properties||right.properties){result.properties={...left.properties,...right.properties};for(const key of Object.keys(left.properties??{}))if(Object.hasOwn(right.properties??{},key))result.properties[key]=mergeSchemas(left.properties[key],right.properties[key]);}
  if(left.items!==undefined&&right.items!==undefined&&!Array.isArray(left.items)&&!Array.isArray(right.items))result.items=mergeSchemas(left.items,right.items);
  if(left.type&&right.type){const a=Array.isArray(left.type)?left.type:[left.type],b=Array.isArray(right.type)?right.type:[right.type];const types=[...new Set(a.flatMap((x:string)=>b.flatMap((y:string)=>x===y?[x]:(x==='integer'&&y==='number'||x==='number'&&y==='integer')?['integer']:[])))];if(!types.length)return {enum:[]};result.type=types.length===1?types[0]:types;}
  if(left.multipleOf!==undefined&&right.multipleOf!==undefined){const a=decimalProfile(left.multipleOf),b=decimalProfile(right.multipleOf),scale=Math.max(a.scale,b.scale),x=a.coefficient*10n**BigInt(scale-a.scale),y=b.coefficient*10n**BigInt(scale-b.scale);let u=x,v=y;while(v){[u,v]=[v,u%v];}result.multipleOf=Number(x/u*y)/10**scale;}
  if(left.required || right.required)result.required=[...new Set([...(left.required??[]),...(right.required??[])])];
  for(const key of ['minimum','exclusiveMinimum','minLength','minItems','minProperties'])if(typeof left[key]==='number'&&typeof right[key]==='number')result[key]=Math.max(left[key],right[key]);
  for(const key of ['maximum','exclusiveMaximum','maxLength','maxItems','maxProperties'])if(typeof left[key]==='number'&&typeof right[key]==='number')result[key]=Math.min(left[key],right[key]);
  return result;
}
export function jsonKeyMatcher(atom: Extract<Atom,{kind:'json-key'}>): (wire:string)=>boolean {
  const patterns = (atom.excludedPatterns ?? []).map(pattern=>RE2JS.compile(pattern));
  const required = atom.pattern ? RE2JS.compile(atom.pattern) : undefined;
  return wire => { try { const value=parseJson<string>(wire); return !atom.excluded.some(key=>stringifyJson(key)===wire) && (!required||required.matcher(value).find()) && patterns.every(pattern=>!pattern.matcher(value).find()); } catch { return false; } };
}
export const jsonStringPattern = STRING;

export function jsonValueMatcher(schema: Value, string: boolean): {longest(input:string,position:number,charge:()=>void):number} {
  const decimal = schema.multipleOf === undefined ? undefined : decimalProfile(schema.multipleOf);
  const stringOptions=schema['x-native-options']??{};
  const pattern = RE2JS.compile(string ? stringPattern(!!stringOptions.json_allow_general_unicode_escapes&&!schema.pattern&&!schema.format&&!Object.hasOwn(schema,'const')&&!schema.enum,stringOptions.json_allowed_escapes) : schema.type==='integer' ? INTEGER : NUMBER), validator = new Validator(withoutPropertyCounts(string?schema:{...schema,type:'number'},stringOptions.lenient,stringOptions.coerce_one_of) as Schema,'2020-12',true);
  return { longest(input,position,charge) {
    const matcher=pattern.matcher(input.slice(position)); if(!matcher.lookingAt())return -1;
    let maximum=position+matcher.end();
    if(!string){const scientific=input.slice(position,maximum).search(/[eE]/);if(scientific>=0&&(decimal||['minimum','maximum','exclusiveMinimum','exclusiveMaximum'].some(key=>schema[key]!==undefined)))maximum=position+scientific;
      const negative=input[position]==='-', bound=negative?schema.minimum??schema.exclusiveMinimum:schema.maximum??schema.exclusiveMaximum;
      const exclusive=negative?schema.minimum===undefined&&schema.exclusiveMinimum!==undefined:schema.maximum===undefined&&schema.exclusiveMaximum!==undefined;
      const valid=(end:number):boolean=>{const raw=input.slice(position,end),comparison=compareDecimal(raw,bound);return comparison!==undefined&&(negative?exclusive?comparison>0:comparison>=0:exclusive?comparison<0:comparison<=0);};
      if(bound!==undefined&&!valid(maximum)){let low=position,high=maximum;while(low<high){const middle=Math.ceil((low+high)/2);if(!valid(middle))high=middle-1;else low=middle;}maximum=low;}
      const full=input.slice(position,maximum);if(!negative&&(schema.minimum!==undefined||schema.exclusiveMinimum!==undefined)){const comparison=compareDecimal(full,schema.minimum??schema.exclusiveMinimum);if(comparison!==undefined&&(schema.minimum!==undefined?comparison<0:comparison<=0))return -1;}
      if(negative&&(schema.maximum!==undefined||schema.exclusiveMaximum!==undefined)){const comparison=compareDecimal(full,schema.maximum??schema.exclusiveMaximum);if(comparison!==undefined&&(schema.maximum!==undefined?comparison>0:comparison>=0))return -1;}
    }
    for(let end=maximum;end>position;end--) {
      charge(); const raw=input.slice(position,end);
      if(end<maximum&&!pattern.matcher(raw).matches())continue;
      try{if((!decimal || decimalMatches(raw,decimal)) && (string||boundsMatch(raw,schema)) && validator.validate(parseJson(raw)).valid)return end;}catch{}
      if(string)break;
    }
    return -1;
  } };
}

function decimalProfile(value: number): {coefficient: bigint; scale: number} {
  if (!(value > 0) || !Number.isFinite(value)) return invalid();
  let coefficient = value, scale = 0;
  while (!Number.isInteger(coefficient) && scale < 400) { coefficient *= 10; scale++; }
  if (!Number.isInteger(coefficient) || coefficient > 4294967295) return invalid();
  while (scale && coefficient % 10 === 0) { coefficient /= 10; scale--; }
  return { coefficient: BigInt(coefficient), scale };
}
function decimalMatches(raw: string, step: {coefficient: bigint; scale: number}): boolean {
  if (/[eE]/.test(raw)) return false;
  const parts = raw.replace(/^-/, '').split('.');
  if (parts.length === 2 && parts[1]!.length !== step.scale) return false;
  const coefficient = BigInt(parts.join('')) * (parts.length === 1 ? 10n ** BigInt(step.scale) : 1n);
  return coefficient % step.coefficient === 0n;
}

export function preserveJsonOrder<T>(value: T, wire: string): T {
  const tokens = wire.match(/"(?:[^"\\]|\\.)*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\],:]/g) ?? [];
  let offset = 0;
  const walk = (node: any): any => {
    const token = tokens[offset++];
    if(token==='['){if(!Array.isArray(node))node=[];let index=0;while(tokens[offset]!==']'){node[index]=walk(node[index]);index++;if(tokens[offset]===',')offset++;}offset++;return node;}
    if(token!=='{')return token===undefined?node:JSON.parse(token);
    if(!node||typeof node!=='object'||Array.isArray(node))node={};
    const original=new Map(Object.entries(node)),keys:string[]=[];
    while(tokens[offset]!=='}'){
      const key=JSON.parse(tokens[offset++]!);if(!keys.includes(key))keys.push(key);offset++;Object.defineProperty(node,key,{value:walk(original.get(key)),enumerable:true,writable:true,configurable:true});if(tokens[offset]===',')offset++;
    }
    offset++;const proxy=new Proxy(node,{ownKeys:()=>[...keys,...Reflect.ownKeys(node).filter(key=>typeof key!=='string'||!keys.includes(key))]});copyNumberSources(node,proxy);return proxy;
  };
  return walk(value);
}

export function jsonKeyPattern(atom: Extract<Atom,{kind:'json-key'}>): string {
  return stringPattern(!atom.pattern&&!!(atom.excluded.length||atom.excludedPatterns?.length),atom.options?.json_allowed_escapes);
}
function stringPattern(general:boolean, allowed: string='nrbtf\\"u'):string {
  const alternatives=['[^"\\\\\\x00-\\x1f\\x7f]'];
  for(const char of '\\"bfnrt')if(allowed.includes(char))alternatives.push(quoteLiteral('\\'+char));
  if(allowed.includes('u'))alternatives.push(general?'\\\\u(?:[0-9a-cA-Ce-fE-F][0-9a-fA-F]{3}|[dD][0-7][0-9a-fA-F]{2}|[dD][89aAbB][0-9a-fA-F]{2}\\\\u[dD][c-fC-F][0-9a-fA-F]{2})':'\\\\u00(?:[01][0-9a-fA-F]|7[fF])');
  return '"(?:'+alternatives.join('|')+')*"';
}
function quoteLiteral(value:string):string{return value.replace(/[\\.\^$|?*+()\[\]{}]/g,'\\$&');}

function propertyCount(wire: string): number {
  let depth=0,quoted=false,count=0;
  for(let i=0;i<wire.length;i++){const char=wire[i];if(quoted){if(char==='\\')i++;else if(char==='"')quoted=false;continue;}if(char==='"')quoted=true;else if(char==='{'||char==='[')depth++;else if(char==='}'||char===']')depth--;else if(char===':'&&depth===1)count++;}
  return count;
}
function withoutPropertyCounts(value:any,lenient=false,coerce=false):any {
  if(!value||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(item=>withoutPropertyCounts(item,lenient,coerce));
  const result:any={};
  const maps=['properties','patternProperties','$defs','definitions'];
  const single=['additionalProperties','items','additionalItems'];
  const lists=['allOf','anyOf','oneOf','prefixItems'];
  for(const [key,item] of Object.entries(value)){
    if(['minProperties','maxProperties','multipleOf','minimum','maximum','exclusiveMinimum','exclusiveMaximum'].includes(key)||lenient&&unimplemented.has(key))continue;
    let child:any=item;
    if(key==='type')child=item==='integer'?'number':Array.isArray(item)?item.map(type=>type==='integer'?'number':type):item;
    else if(maps.includes(key)&&item&&typeof item==='object')child=Object.fromEntries(Object.entries(item).map(([name,schema])=>[name,withoutPropertyCounts(schema,lenient,coerce)]));
    else if(single.includes(key)||lists.includes(key))child=withoutPropertyCounts(item,lenient,coerce);
    Object.defineProperty(result,key==='oneOf'&&coerce?'anyOf':key,{value:child,enumerable:true,writable:true,configurable:true});
  }
  return result;
}

function constantMatches(schema: Value, raw: string, value: unknown): boolean {
  const check={...schema};delete check.const;delete check.enum;
  if(typeof value==='number'){
    if(schema.multipleOf!==undefined&&!decimalMatches(raw,decimalProfile(schema.multipleOf)))return false;
    delete check.multipleOf;for(const key of ['minimum','maximum','exclusiveMinimum','exclusiveMaximum'])delete check[key];if(!boundsMatch(raw,schema))return false;
  }
  try{return new Validator(check as Schema,'2020-12',true).validate(value).valid;}catch{return false;}
}

function constantNumber(value:number,raw:string):string {
  // LLGuidance converts numeric constants to f64 bounds, then uses its integer
  // range compiler only when serde classified the source number as signed i64.
  if(/^-?(?:0|[1-9][0-9]*)$/.test(raw)&&raw!=='-0'){
    const source=BigInt(raw),minimum=-(1n<<63n),maximum=(1n<<63n)-1n;
    if(source>=minimum&&source<=maximum){const integer=BigInt(Math.trunc(value));return String(integer<minimum?minimum:integer>maximum?maximum:integer);}
  }
  if(Object.is(value,-0))return '-0';
  const text=String(value),match=/^(-?)([0-9]+)(?:\.([0-9]+))?[eE]([+-]?[0-9]+)$/.exec(text);
  if(!match)return text;
  const digits=match[2]!+(match[3]??''),point=match[2]!.length+Number(match[4]);
  return match[1]+(point<=0?'0.'+'0'.repeat(-point)+digits:point>=digits.length?digits+'0'.repeat(point-digits.length):digits.slice(0,point)+'.'+digits.slice(point));
}

function compareDecimal(raw: string, bound: number): number | undefined {
  const normalize=(value:string):{negative:boolean;digits:string;exponent:number}|undefined=>{
    const match=/^(-?)([0-9]+)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(value);if(!match)return undefined;
    let digits=(match[2]!+(match[3]??'')).replace(/^0+/,'');if(!digits)return {negative:false,digits:'0',exponent:0};
    let exponent=Number(match[4]??0)-(match[3]?.length??0);const trimmed=digits.replace(/0+$/,'');exponent+=digits.length-trimmed.length;digits=trimmed;
    return {negative:match[1]==='-',digits,exponent};
  };
  const left=normalize(raw),right=normalize(String(bound));if(!left||!right)return undefined;
  if(left.negative!==right.negative)return left.negative?-1:1;
  if(left.digits==='0'||right.digits==='0')return left.digits===right.digits?0:(left.digits==='0'?-1:1)*(left.negative?-1:1);
  const size=left.digits.length+left.exponent-(right.digits.length+right.exponent);let comparison=Math.sign(size);
  if(!comparison)for(let i=0;i<Math.max(left.digits.length,right.digits.length);i++){const a=left.digits[i]??'0',b=right.digits[i]??'0';if(a!==b){comparison=a<b?-1:1;break;}}
  return left.negative?-comparison:comparison;
}
function boundsMatch(raw:string,schema:Value):boolean {
  for(const [key,sign,equal] of [['minimum',1,true],['maximum',-1,true],['exclusiveMinimum',1,false],['exclusiveMaximum',-1,false]] as const){if(schema[key]===undefined)continue;const comparison=compareDecimal(raw,schema[key]);if(comparison===undefined||comparison*sign<0||!equal&&comparison===0)return false;}
  return true;
}

function normalizeJson(wire:string, options:Value):string {
  if(options.item_separator===undefined&&options.key_separator===undefined&&options.whitespace_pattern==null)return wire;
  const item=RE2JS.compile(options.item_separator??','),key=RE2JS.compile(options.key_separator??':'),skip=options.whitespace_pattern==null?undefined:RE2JS.compile(options.whitespace_pattern);
  const stack:{object:boolean;phase:'key'|'colon'|'value'|'after'}[]=[];
  let offset=0,result='';
  const match=(regex:RE2JS):number=>{const matcher=regex.matcher(wire.slice(offset));return matcher.lookingAt()?matcher.end():-1;};
  while(offset<wire.length){
    if(skip){const length=match(skip);if(length>0){offset+=length;result+=' ';if(offset===wire.length)break;}}
    const char=wire[offset]!,state=stack.at(-1);
    if(/\s/.test(char)){result+=char;offset++;continue;}
    if(char===']'||char==='}'){result+=char;offset++;stack.pop();continue;}
    if(state?.phase==='colon'){const length=match(key);if(length<0)throw new Error('invalid_json_grammar_projection');result+=':';offset+=length;state.phase='value';continue;}
    if(state?.phase==='after'){const length=match(item);if(length<0)throw new Error('invalid_json_grammar_projection');result+=',';offset+=length;state.phase=state.object?'key':'value';continue;}
    if(char==='{'||char==='['){if(state)state.phase='after';stack.push({object:char==='{',phase:char==='{'?'key':'value'});result+=char;offset++;continue;}
    if(char==='"'){let end=offset+1;while(end<wire.length){if(wire[end]==='\\'){end+=2;continue;}if(wire[end++]==='"')break;}result+=wire.slice(offset,end);offset=end;if(state)state.phase=state.object&&state.phase==='key'?'colon':'after';continue;}
    const token=/^(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/.exec(wire.slice(offset));
    if(!token)throw new Error('invalid_json_grammar_projection');result+=token[0];offset+=token[0].length;if(state)state.phase='after';
  }
  return result;
}
