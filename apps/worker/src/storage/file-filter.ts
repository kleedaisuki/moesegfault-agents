import { HttpError,encoder } from '../util.js';
import { numberSource,stringifyJson } from '../json.js';
type Filter=Record<string,any>;
export interface FilePredicate {sql:string;bindings:string[]}
export function compileFileFilter(filter:unknown,start=1):FilePredicate{
  const bindings:string[]=[];let nodes=0;
  const invalid=(code='invalid_file_search_filter'):never=>{throw new HttpError(400,code);};
  const scalar=(value:unknown)=>typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)||typeof value==='string'&&encoder.encode(value).length<=512;
  const bind=(value:string)=>{bindings.push(value);return `?${start+bindings.length-1}`;};
  const valuePredicate=(container:Filter|unknown[],key:string|number,operator:string):string=>{
    const value=(container as Filter)[key],parameter=bind(typeof value==='number'?numberSource(container,key)??String(value):stringifyJson(value));
    const compatible=typeof value==='number'?"attr.type IN ('integer','real')":typeof value==='string'?"attr.type='text'":"attr.type IN ('true','false')";
    return `(${compatible} AND attr.value ${operator} json_extract(${parameter},'$'))`;
  };
  const visit=(value:unknown,depth:number):string=>{
    if(depth>8||++nodes>64)return invalid('file_search_filter_too_complex');
    if(!value||typeof value!=='object'||Array.isArray(value))return invalid();const f=value as Filter;
    if(f.type==='and'||f.type==='or'){
      if(Object.keys(f).some(k=>!['type','filters'].includes(k))||!Array.isArray(f.filters)||!f.filters.length||f.filters.length>64)return invalid();
      return `(${f.filters.map((child:unknown)=>visit(child,depth+1)).join(f.type==='and'?' AND ':' OR ')})`;
    }
    if(Object.keys(f).some(k=>!['type','key','value'].includes(k))||typeof f.key!=='string'||!f.key||[...f.key].length>64||/\p{Cc}/u.test(f.key)||!['eq','ne','gt','gte','lt','lte','in','nin'].includes(f.type))return invalid();
    const key=bind(f.key);let predicate:string;
    if(f.type==='in'||f.type==='nin'){
      if(!Array.isArray(f.value)||!f.value.length||f.value.length>100||f.value.some((v:unknown)=>!scalar(v)))return invalid();
      const values=f.value.map((_:unknown,index:number)=>valuePredicate(f.value,index,'=')).join(' OR ');predicate=f.type==='nin'?`NOT (${values})`:`(${values})`;
    }else{
      if(!scalar(f.value)||['gt','gte','lt','lte'].includes(f.type)&&typeof f.value==='boolean')return invalid();
      predicate=valuePredicate(f,'value',({eq:'=',ne:'!=',gt:'>',gte:'>=',lt:'<',lte:'<='} as Record<string,string>)[f.type]!);
    }
    return `EXISTS (SELECT 1 FROM json_each(vf.attributes_json) AS attr WHERE attr.key=${key} AND ${predicate})`;
  };
  return {sql:filter===null||filter===undefined?'1':visit(filter,0),bindings};
}
