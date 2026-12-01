import { decode as decodePng, encode as encodePng, convertIndexedToRgb } from 'fast-png';
import { GifReader } from 'omggif';
import WEBP_DECODER from '../vendor/libwebp/decoder.wasm';
import JPEG_DECODER from '../vendor/zune-jpeg/jpeg-decoder.wasm';
import { HttpError, base64url, decoder } from './util.js';
import { inspectImage } from './attachments.js';

interface Raster { width:number;height:number;channels:number;depth:8|16;data:Uint8Array|Uint16Array }
interface Sampling { start:number;weights:Float32Array }
const f32=Math.fround;
const failure=():never=>{throw new HttpError(422,'compaction_media_transport_unsupported');};
interface WebpExports extends WebAssembly.Exports {
  memory:WebAssembly.Memory;
  malloc:(size:number)=>number;
  free:(pointer:number)=>void;
  decode_image:(pointer:number,length:number)=>number;
  image_width:()=>number;
  image_height:()=>number;
  image_channels:()=>number;
  _initialize:()=>void;
}
let webpCodec:WebpExports|undefined;

function exifOrientation(bytes:Uint8Array):number {
  try {
    let offset=0;
    if (decoder.decode(bytes.subarray(0,6))==='Exif\0\0') offset=6;
    const view=new DataView(bytes.buffer,bytes.byteOffset+offset,bytes.length-offset);
    const little=view.getUint16(0)===0x4949;
    if ((!little&&view.getUint16(0)!==0x4d4d)||view.getUint16(2,little)!==42) return 1;
    const directory=view.getUint32(4,little),count=view.getUint16(directory,little);
    for(let index=0;index<count;index++){
      const entry=directory+2+12*index;
      if(view.getUint16(entry,little)!==0x0112)continue;
      if(view.getUint16(entry+2,little)!==3||view.getUint32(entry+4,little)!==1)return 1;
      const orientation=view.getUint16(entry+8,little);return orientation>=1&&orientation<=8?orientation:1;
    }
  } catch { return 1; }
  return 1;
}
function orientation(bytes:Uint8Array,mime:string):number {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(mime==='image/jpeg'){
    for(let offset=2;offset+4<=bytes.length;){
      if(bytes[offset++]!==0xff)break;
      while(bytes[offset]===0xff)offset++;
      const marker=bytes[offset++];
      if(marker===0xda||marker===0xd9)break;
      if(marker===1||(marker!==undefined&&marker>=0xd0&&marker<=0xd7))continue;
      if(offset+2>bytes.length)break;
      const length=view.getUint16(offset);if(length<2||offset+length>bytes.length)break;
      if(marker===0xe1&&decoder.decode(bytes.subarray(offset+2,offset+8))==='Exif\0\0')return exifOrientation(bytes.subarray(offset+2,offset+length));
      offset+=length;
    }
  }
  if(mime==='image/webp')for(let offset=12;offset+8<=bytes.length;){
    const length=view.getUint32(offset+4,true);
    if(offset+8+length>bytes.length)break;
    if(decoder.decode(bytes.subarray(offset,offset+4))==='EXIF')return exifOrientation(bytes.subarray(offset+8,offset+8+length));
    offset+=8+length+(length%2);
  }
  return 1;
}

function png(bytes:Uint8Array):Raster {
  const image=decodePng(bytes),pixels=image.width*image.height;
  let data=image.data,channels=image.channels,depth:8|16=image.depth===16?16:8;
  if(image.palette){data=convertIndexedToRgb(image);channels=image.palette[0]!.length;depth=8;}
  else if(image.depth<8){
    const expanded=new Uint8Array(pixels),rowBytes=Math.ceil(image.width*image.depth/8),mask=(1<<image.depth)-1;
    for(let y=0;y<image.height;y++)for(let x=0;x<image.width;x++)expanded[y*image.width+x]=Math.round(((data[y*rowBytes+Math.floor(x*image.depth/8)]!>>(8-image.depth-(x*image.depth)%8))&mask)*255/mask);
    data=expanded;
  }
  if(image.transparency&&[1,3].includes(channels)){
    const source=data,expanded=depth===16?new Uint16Array(pixels*(channels+1)):new Uint8Array(pixels*(channels+1)),max=depth===16?65535:255;
    for(let index=0;index<pixels;index++){
      let transparent=true;
      for(let channel=0;channel<channels;channel++){
        const value=source[index*channels+channel]!;expanded[index*(channels+1)+channel]=value;
        const key=image.depth<8?Math.round(image.transparency[channel]!*255/((1<<image.depth)-1)):image.transparency[channel];
        transparent&&=value===key;
      }
      expanded[index*(channels+1)+channels]=transparent?0:max;
    }
    data=expanded;channels++;
  }
  return {width:image.width,height:image.height,channels,depth,data:data instanceof Uint8ClampedArray?new Uint8Array(data.buffer,data.byteOffset,data.byteLength):data};
}
function webp(bytes:Uint8Array):Raster{
  if(!webpCodec){
    const instance=new WebAssembly.Instance(WEBP_DECODER,{env:{emscripten_notify_memory_growth:()=>undefined}});
    webpCodec=instance.exports as WebpExports;
    webpCodec._initialize();
  }
  const codec=webpCodec,input=codec.malloc(bytes.length);
  if(!input)return failure();
  let output=0;
  try{
    new Uint8Array(codec.memory.buffer,input,bytes.length).set(bytes);
    output=codec.decode_image(input,bytes.length);
    if(!output)return failure();
    const width=codec.image_width(),height=codec.image_height(),channels=codec.image_channels();
    const data=new Uint8Array(codec.memory.buffer,output,width*height*channels).slice();
    return {width,height,channels,depth:8,data};
  }finally{if(output)codec.free(output);codec.free(input);}
}
interface JpegExports extends WebAssembly.Exports {
  memory:WebAssembly.Memory;
  jpeg_alloc:(length:number)=>number;
  jpeg_free:(pointer:number,length:number)=>void;
  jpeg_decode:(pointer:number,length:number)=>number;
  jpeg_width:()=>number;
  jpeg_height:()=>number;
  jpeg_channels:()=>number;
}
let jpegCodec:JpegExports|undefined;
function jpeg(bytes:Uint8Array):Raster {
  const codec=jpegCodec??=new WebAssembly.Instance(JPEG_DECODER).exports as JpegExports;
  const input=codec.jpeg_alloc(bytes.length);
  if(!input)return failure();
  let output=0,size=0;
  try {
    new Uint8Array(codec.memory.buffer,input,bytes.length).set(bytes);
    output=codec.jpeg_decode(input,bytes.length);
    if(!output)return failure();
    const width=codec.jpeg_width(),height=codec.jpeg_height(),channels=codec.jpeg_channels();
    size=width*height*channels;
    return {width,height,channels,depth:8,data:new Uint8Array(codec.memory.buffer,output,size).slice()};
  } catch(error) {
    if(error instanceof WebAssembly.RuntimeError)jpegCodec=undefined;
    throw error;
  } finally {
    if(output)codec.jpeg_free(output,size);
    codec.jpeg_free(input,bytes.length);
  }
}
async function decode(bytes:Uint8Array,mime:string):Promise<Raster>{
  if(mime==='image/png')return png(bytes);
  if(mime==='image/jpeg')return jpeg(bytes);
  if(mime==='image/gif'){
    const reader=new GifReader(bytes),data=new Uint8Array(reader.width*reader.height*4);
    reader.decodeAndBlitFrameRGBA(0,data);
    return {width:reader.width,height:reader.height,channels:4,depth:8,data};
  }
  if(mime==='image/webp')return webp(bytes);
  return failure();
}

function samples(source:number,target:number):Sampling[]{
  const ratio=f32(source/target),scale=Math.max(1,ratio),result:Sampling[]=[];
  for(let index=0;index<target;index++){
    const center=f32(f32(index+0.5)*ratio),start=Math.max(0,Math.min(source-1,Math.floor(f32(center-scale)))),end=Math.max(start+1,Math.min(source,Math.ceil(f32(center+scale))));
    const weights=new Float32Array(end-start),position=f32(center-0.5);
    let sum=0;
    for(let current=start;current<end;current++){
      const distance=Math.abs(f32(f32(current-position)/scale));
      const weight=distance<1?f32(1-distance):0;
      weights[current-start]=weight;sum=f32(sum+weight);
    }
    for(let current=0;current<weights.length;current++)weights[current]=f32(weights[current]!/sum);
    result.push({start,weights});
  }
  return result;
}
export function resizeTriangle(image:Raster,max=512):Raster{
  const ratio=Math.min(max/image.width,max/image.height,1),width=Math.max(1,Math.round(image.width*ratio)),height=Math.max(1,Math.round(image.height*ratio));
  if(width===image.width&&height===image.height)return image;
  const vertical=samples(image.height,height),horizontal=samples(image.width,width),channels=image.channels;
  const temporary=new Float32Array(image.width*height*channels);
  for(let y=0;y<height;y++){
    const row=vertical[y]!;
    for(let x=0;x<image.width;x++)for(let channel=0;channel<channels;channel++){
      let sum=0;
      for(let index=0;index<row.weights.length;index++)sum=f32(sum+f32(image.data[((row.start+index)*image.width+x)*channels+channel]!*row.weights[index]!));
      temporary[(y*image.width+x)*channels+channel]=sum;
    }
  }
  const data=image.depth===16?new Uint16Array(width*height*channels):new Uint8Array(width*height*channels),maximum=image.depth===16?65535:255;
  for(let x=0;x<width;x++){
    const column=horizontal[x]!;
    for(let y=0;y<height;y++)for(let channel=0;channel<channels;channel++){
      let sum=0;
      for(let index=0;index<column.weights.length;index++)sum=f32(sum+f32(temporary[(y*image.width+column.start+index)*channels+channel]!*column.weights[index]!));
      data[(y*width+x)*channels+channel]=Math.round(Math.max(0,Math.min(maximum,sum)));
    }
  }
  return {...image,width,height,data};
}
function orient(image:Raster,value:number):Raster{
  if(value===1)return image;
  const swap=value>=5,width=swap?image.height:image.width,height=swap?image.width:image.height;
  const data=image.depth===16?new Uint16Array(image.data.length):new Uint8Array(image.data.length);
  for(let y=0;y<image.height;y++)for(let x=0;x<image.width;x++){
    const dx=value===2||value===3?image.width-1-x:value===5||value===8?y:value===6||value===7?image.height-1-y:x;
    const dy=value===3||value===4?image.height-1-y:value===5||value===6?x:value===7||value===8?image.width-1-x:y;
    for(let channel=0;channel<image.channels;channel++)data[(dy*width+dx)*image.channels+channel]=image.data[(y*image.width+x)*image.channels+channel]!;
  }
  return {...image,width,height,data};
}

export async function normalizeLowDetailImage(url:string):Promise<string>{
  try{
    const match=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(url);
    if(!match)return failure();
    const bytes=Uint8Array.from(atob(match[2]!),character=>character.charCodeAt(0));
    const metadata=inspectImage(bytes);
    if(metadata.mime!==match[1])return failure();
    if(Math.max(metadata.width,metadata.height)<=512)return url;
    if(metadata.width>8192||metadata.height>8192)return failure();
    const image=await decode(bytes,match[1]!);
    if(!image.width||!image.height||image.width>8192||image.height>8192||image.data.byteLength>16*1024*1024)return failure();
    // Match image-rs: resize the stored raster, then orient only the small view.
    const result=orient(resizeTriangle(image),orientation(bytes,match[1]!));
    const png=encodePng(result);
    const base64=base64url(png).replaceAll('-','+').replaceAll('_','/')+'='.repeat((3-png.length%3)%3);
    return `data:image/png;base64,${base64}`;
  }catch(error){if(error instanceof HttpError)throw error;console.error(JSON.stringify({event:'compaction.image_decode_failed',error:String(error)}));return failure();}
}
