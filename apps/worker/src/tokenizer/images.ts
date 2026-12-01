// Ported from DeepSeek recipe 935817c66f5d6e64838f419692545f06787e485f (MIT; assets/deepseek/LICENSE-RECIPE).
import { HttpError } from '../util.js';
import type { Image } from './convert.js';
function failure(code: string): never { throw new HttpError(422,code); }
function fitted(width: number, height: number): {width:number;height:number;tokens:number} {
  const result = (w:number,h:number) => ({width:w,height:h,tokens:Math.ceil(h / 42) * (Math.ceil(w / 42) + 1) + 2});
  const pixels=width*height;
  if (pixels<544*544 && pixels>0) {const ratio=Math.sqrt(544*544/pixels);width=Math.floor(width*ratio);height=Math.floor(height*ratio);}
  let next=result(Math.ceil(width/14)*14,Math.ceil(height/14)*14);
  if (next.tokens<=1024) return next;
  const ratio=height/width,maxW=Math.sqrt(1022/ratio+0.25)-0.5,maxH=maxW*ratio;
  if (maxW<1) return result(42,Math.floor(1022/2)*42);
  if (maxH<1) return result(1021*42,42);
  const beta=Math.min(Math.floor(maxW)*42/width,Math.floor(maxH)*42/height);
  return result(Math.floor(width*beta/14)*14,Math.floor(height*beta/14)*14);
}
export function dimensionTokens(width: number, height: number, detail = 'auto'): number {
  if (!width||!height||width>8192||height>8192) return failure('token_count_image_dimensions_unavailable');
  if (detail==='low' && Math.max(width,height)>512) {const ratio=512/Math.max(width,height);width=Math.max(1,Math.round(width*ratio));height=Math.max(1,Math.round(height*ratio));}
  for(let attempt=0;attempt<6;attempt++) {
    let previous=fitted(width,height),converged=false;
    for(let i=1;i<10;i++) { const next=fitted(previous.width,previous.height); if(next.width===previous.width&&next.height===previous.height&&next.tokens===previous.tokens) {converged=true;break;} previous=next; }
    if(!converged) return failure('token_count_image_resize_failed');
    if(previous.width<=16383&&previous.height<=16383)return previous.tokens;
    const long=Math.floor(16383/14)*14,short=Math.ceil(Math.max(1,Math.round(Math.min(previous.width,previous.height)*long/Math.max(previous.width,previous.height)))/14)*14;
    [width,height]=previous.width>=previous.height?[long,short]:[short,long];
  }
  return failure('token_count_image_resize_failed');
}
export function imageHeader(bytes: Uint8Array): {mime:string;width:number;height:number} {
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),text=(offset:number,length:number)=>String.fromCharCode(...bytes.subarray(offset,offset+length));
  if(bytes.length>=33&&bytes[0]===137&&text(1,3)==='PNG'&&text(12,4)==='IHDR')return {mime:'image/png',width:data.getUint32(16),height:data.getUint32(20)};
  if(bytes.length>=13&&['GIF87a','GIF89a'].includes(text(0,6)))return {mime:'image/gif',width:data.getUint16(6,true),height:data.getUint16(8,true)};
  if(bytes.length>=30&&text(0,4)==='RIFF'&&text(8,4)==='WEBP') {
    const kind=text(12,4);
    if(kind==='VP8X')return {mime:'image/webp',width:1+bytes[24]+(bytes[25]<<8)+(bytes[26]<<16),height:1+bytes[27]+(bytes[28]<<8)+(bytes[29]<<16)};
    if(kind==='VP8 '&&bytes[23]===157&&bytes[24]===1&&bytes[25]===42)return {mime:'image/webp',width:data.getUint16(26,true)&16383,height:data.getUint16(28,true)&16383};
    if(kind==='VP8L'&&bytes[20]===47) {const bits=data.getUint32(21,true);return {mime:'image/webp',width:(bits&16383)+1,height:((bits>>>14)&16383)+1};}
  }
  if(bytes.length>=4&&bytes[0]===255&&bytes[1]===216) {
    let offset=2;
    while(offset+4<=bytes.length) {
      if(bytes[offset]!==255)return failure('invalid_image_source');
      while(bytes[offset]===255)offset++;
      const marker=bytes[offset++];if(marker===217||marker===218)break;
      if(marker===1||marker>=208&&marker<=215)continue;
      if(offset+2>bytes.length)break;
      const length=data.getUint16(offset);if(length<2||offset+length>bytes.length)break;
      if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)&&length>=8)return {mime:'image/jpeg',width:data.getUint16(offset+5),height:data.getUint16(offset+3)};
      offset+=length;
    }
  }
  return failure('invalid_image_source');
}
export function imageAdjustment(images: Image[]): number {
  if(images.length>8)return failure('token_count_image_limit');
  let totalBytes=0,tokens=0;
  for(const image of images) {
    const match=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(image.url);
    if(!match)return failure(image.url.startsWith('data:')?'invalid_image_source':'token_count_image_not_prepared');
    let raw:string;try{raw=atob(match[2]);}catch{return failure('invalid_image_source');}
    if(!raw.length||raw.length>5*1024*1024)return failure('invalid_image_size');
    totalBytes+=raw.length;if(totalBytes>4*1024*1024)return failure('attachments_too_large');
    const header=imageHeader(Uint8Array.from(raw,char=>char.charCodeAt(0)));
    if(header.mime!==match[1])return failure('invalid_image_source');
    tokens+=dimensionTokens(header.width,header.height,image.detail)-1;
  }
  return tokens;
}
