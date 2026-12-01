// Ported from text-splitter 0.33.1 (MIT; assets/text-splitter/LICENSE.txt).
import { countPlainDeepSeek } from '../tokenizer.js';
import { HttpError } from '../util.js';
export interface TokenChunk { text:string; byte_start:number; byte_end:number }
export interface ChunkResume {cursor_utf16:number;previous_end_utf16:number;max_chunk_bytes:number;emitted_chunks?:number}
export interface ResumableChunk {chunk:TokenChunk;resume:ChunkResume}
export type ChunkingStrategy = {type:'auto'} | {type:'static';static:{max_chunk_size_tokens:number;chunk_overlap_tokens:number}};
interface Section {start:number;end:number}
interface Break extends Section {level:number}
interface Candidate {level:number;first:Section;lower?:number}
const word=new Intl.Segmenter('und',{granularity:'word'}),sentence=new Intl.Segmenter('und',{granularity:'sentence'}),grapheme=new Intl.Segmenter('und',{granularity:'grapheme'});

class Chunker {
  private cursor=0;
  private previousEnd=0;
  private maxBytes?:number;
  private cache=new Map<string,number>();
  private contentCache=new Map<string,number>();
  private emitted=0;
  private checkpointPositions:Uint32Array;
  private checkpointBytes:Uint32Array;
  private byteCache=new Map<number,number>();
  private levelCounts=new Map<number,number>();
  private breakScanner=/[\r\n]+/g;
  private nextBreak:Break|undefined;
  constructor(private text:string,private capacity:number,private overlap:number,private byteLimit:number,resume?:ChunkResume) {
    const slots=Math.floor(text.length/1024)+1;
    this.checkpointPositions=new Uint32Array(slots);this.checkpointBytes=new Uint32Array(slots);
    let bytes=0,index=0,slot=1;
    for(const char of text){index+=char.length;const code=char.codePointAt(0)!;bytes+=code<=127?1:code<=2047?2:code<=65535?3:4;if(index>=slot*1024&&slot<slots){this.checkpointPositions[slot]=index;this.checkpointBytes[slot]=bytes;slot++;}}
    for(const match of text.matchAll(/[\r\n]+/g)){const level=this.lineLevel(match[0]);this.levelCounts.set(level,(this.levelCounts.get(level)??0)+1);}
    this.nextBreak=this.nextLineBreak();
    if(resume){
      if(!Number.isInteger(resume.cursor_utf16)||!Number.isInteger(resume.previous_end_utf16)||resume.cursor_utf16<0||resume.cursor_utf16>text.length||resume.previous_end_utf16<resume.cursor_utf16||resume.previous_end_utf16>text.length||!Number.isInteger(resume.max_chunk_bytes)||resume.max_chunk_bytes<0)throw new HttpError(500,'file_search_chunk_checkpoint_invalid');
      for(const position of [resume.cursor_utf16,resume.previous_end_utf16])if(position>0&&text.charCodeAt(position)>=0xdc00&&text.charCodeAt(position)<=0xdfff&&text.charCodeAt(position-1)>=0xd800&&text.charCodeAt(position-1)<=0xdbff)throw new HttpError(500,'file_search_chunk_checkpoint_invalid');
      this.cursor=resume.cursor_utf16;this.previousEnd=resume.previous_end_utf16;this.maxBytes=resume.max_chunk_bytes||undefined;this.emitted=resume.emitted_chunks??0;
    }
  }
  private lineLevel(value:string):number {let count=0;for(let i=0;i<value.length;i++){if(value.charCodeAt(i)===13&&value.charCodeAt(i+1)===10)i++;count++;}return count;}
  private nextLineBreak():Break|undefined {const match=this.breakScanner.exec(this.text);return match?{start:match.index,end:match.index+match[0].length,level:this.lineLevel(match[0])}:undefined;}
  private offset(index:number):number {
    const cached=this.byteCache.get(index);if(cached!==undefined)return cached;
    let slot=Math.floor(index/1024);if(this.checkpointPositions[slot]>index)slot--;
    let position=this.checkpointPositions[slot],bytes=this.checkpointBytes[slot];
    while(position<index){const code=this.text.codePointAt(position)!;bytes+=code<=127?1:code<=2047?2:code<=65535?3:4;position+=code>65535?2:1;}
    this.byteCache.set(index,bytes);return bytes;
  }
  private bytes(start:number,end:number):number {return this.offset(end)-this.offset(start);}
  private async size(start:number,end:number):Promise<number> {
    const key=`${start}:${end}`,cached=this.cache.get(key);if(cached!==undefined)return cached;
    const text=this.text.slice(start,end),memo=this.contentCache.get(text);
    if(memo!==undefined){this.contentCache.delete(text);this.contentCache.set(text,memo);this.cache.set(key,memo);return memo;}
    const value=await countPlainDeepSeek(text);this.cache.set(key,value);
    if(text.length<=32768){this.contentCache.set(text,value);if(this.contentCache.size>64)this.contentCache.delete(this.contentCache.keys().next().value!);}
    return value;
  }
  private *lineSections(level:number):Generator<Section> {
    const pattern=/[\r\n]+/g;pattern.lastIndex=this.cursor;let position=this.cursor,match:RegExpExecArray|null;
    while((match=pattern.exec(this.text))!==null){
      if(match.index===this.cursor&&this.cursor>0&&/[\r\n]/.test(this.text[this.cursor-1]))continue;
      if(this.lineLevel(match[0])<level)continue;
      if(match.index>position)yield {start:position,end:match.index};
      yield {start:match.index,end:match.index+match[0].length};position=match.index+match[0].length;
    }
    if(position<this.text.length)yield {start:position,end:this.text.length};
  }
  private *fallbackSections(level:number):Generator<Section> {
    const value=this.text.slice(this.cursor);
    if(level===0){let index=this.cursor;for(const char of value){yield {start:index,end:index+char.length};index+=char.length;}return;}
    const segmenter=level===1?grapheme:level===2?word:sentence;
    for(const part of segmenter.segment(value))yield {start:this.cursor+part.index,end:this.cursor+part.index+part.segment.length};
  }
  private async correctLevel(candidates:Candidate[],getSections:(level:number)=>Iterable<Section>):Promise<{level?:number;max?:number}> {
    const coalesced:Candidate[]=[];
    for(const candidate of candidates){while(coalesced.length&&this.bytes(this.cursor,coalesced.at(-1)!.first.end)>=this.bytes(this.cursor,candidate.first.end))coalesced.pop();coalesced.push(candidate);}
    let level:number|undefined,max:number|undefined;
    for(const candidate of coalesced){
      const length=this.bytes(this.cursor,candidate.first.end);
      if(length>this.capacity&&await this.probeFits(candidate.first.end,candidate.lower===undefined?[]:getSections(candidate.lower))>this.capacity){max=this.offset(candidate.first.end);break;}
      level=candidate.level;
    }
    return {level,max};
  }
  private async probeFits(end:number,boundaries:Iterable<Section>):Promise<number> {
    const length=this.bytes(this.cursor,end),start=Math.min(this.offset(this.cursor)+this.capacity*8,this.offset(end));
    if(start===this.offset(end))return this.size(this.cursor,end);
    let step=1,skip=0;
    for(const section of boundaries){
      if(section.end>end)break;
      if(this.offset(section.end)<start)continue;
      if(skip){skip--;continue;}
      const boundary=section.end,size=await this.size(this.cursor,boundary);
      if(size>this.capacity+Math.max(1,Math.floor(this.capacity/4))||boundary===end)return size;
      skip=step-1;step*=2;
    }
    return this.size(this.cursor,end);
  }
  private async sections():Promise<{sections:Section[];low:number}> {
    while(this.nextBreak&&this.nextBreak.start<this.cursor){this.levelCounts.set(this.nextBreak.level,(this.levelCounts.get(this.nextBreak.level)??1)-1);this.nextBreak=this.nextLineBreak();}
    const levels=[...this.levelCounts].filter(([,count])=>count>0).map(([level])=>level).sort((a,b)=>a-b);
    const candidates:Candidate[]=[];let lower:number|undefined;
    for(const level of levels){const first=this.lineSections(level).next().value;if(first)candidates.push({level,first,lower});lower=level;}
    const semantic=await this.correctLevel(candidates,level=>this.lineSections(level));
    let source:Iterable<Section>,max=semantic.max;
    if(semantic.level!==undefined)source=this.lineSections(semantic.level);
    else {
      const fallbackCandidates:Candidate[]=[];
      for(let level=0;level<4;level++){const first=this.fallbackSections(level).next().value;if(first)fallbackCandidates.push({level,first,lower:level===3?2:undefined});}
      const fallback=await this.correctLevel(fallbackCandidates,level=>this.fallbackSections(level));
      if(fallback.max!==undefined)max=max===undefined?fallback.max:Math.min(max,fallback.max);
      source=this.fallbackSections(fallback.level ?? 0);
    }
    const iterator=source[Symbol.iterator]();
    const result:Section[]=[];let done=false,low=0,previousEquals:number|undefined,target=this.maxBytes ?? this.capacity;
    while(!done){
      const previous=result.length;
      for(;;){const item=iterator.next();if(item.done||max!==undefined&&this.offset(item.value.start)>max){done=true;break;}const section=item.value;result.push(section);if(this.bytes(this.cursor,section.end)>target)break;}
      if(result.length===previous)break;
      const final=result.at(-1)!;
      if(this.bytes(this.cursor,final.end)<target)break;
      const size=await this.size(this.cursor,final.end);
      if(size<=this.capacity){const finalOffset=this.bytes(this.cursor,final.end),average=Math.ceil(finalOffset/Math.max(size,1));target=finalOffset+Math.max(this.capacity-size,1)*average+Math.ceil(finalOffset/10);}
      if(size<this.capacity)low=result.length-1;
      else if(size===this.capacity){if(previousEquals!==undefined&&previousEquals<size)break;previousEquals=size;}
      else break;
    }
    return {sections:result,low};
  }
  private async select(sections:Section[],low:number):Promise<number> {
    let high=sections.length-1,end=this.cursor,equal=false,successful:number|undefined,successfulSize:number|undefined;
    while(low<=high){const middle=low+Math.floor((high-low)/2),next=sections[middle].end,size=await this.size(this.cursor,next);
      if(size<this.capacity&&next>end){end=next;successful=middle;successfulSize=size;}
      if(size===this.capacity&&(next<end||!equal)){end=next;successful=middle;successfulSize=size;equal=true;}
      if(size>this.capacity&&middle===0&&end===this.cursor){end=next;successful=middle;successfulSize=size;}
      if(size<this.capacity)low=middle+1;else if(middle>0)high=middle-1;else break;
    }
    if(successful!==undefined&&successfulSize!==undefined)for(let i=successful+1;i<sections.length;i++){const size=await this.size(this.cursor,sections[i].end);if(size>successfulSize)break;if(sections[i].end>end)end=sections[i].end;}
    return end;
  }
  private async advance(sections:Section[],end:number):Promise<void> {
    if(!this.overlap){this.cursor=end;return;}
    let start=end,low=0,high=sections.findIndex(section=>section.end>=end);if(high<0)high=sections.length-1;
    while(low<=high){const middle=low+Math.floor((high-low)/2),offset=sections[middle].start,size=await this.size(offset,end);
      if(size<=this.overlap&&offset<start&&offset>this.cursor)start=offset;
      if(size<this.overlap&&middle>0)high=middle-1;else low=middle+1;
    }
    this.cursor=start;
  }
  async *iterate():AsyncGenerator<ResumableChunk> {
    while(this.cursor<this.text.length){const start=this.cursor,{sections,low}=await this.sections();if(!sections.length)break;
      const end=await this.select(sections,low);if(end<=start)throw new HttpError(500,'file_search_chunking_failed');
      this.maxBytes=Math.max(this.maxBytes ?? 0,this.bytes(start,end));this.cache.clear();this.byteCache.clear();await this.advance(sections,end);
      if(end<=this.previousEnd)continue;this.previousEnd=end;
      const bytes=this.bytes(start,end);if(bytes>this.byteLimit)throw new HttpError(400,'file_search_embedding_input_byte_limit');
      if(this.emitted>=65536)throw new HttpError(400,'file_search_chunk_count_limit');
      this.emitted++;
      yield {chunk:{text:this.text.slice(start,end),byte_start:this.offset(start),byte_end:this.offset(end)},resume:{cursor_utf16:this.cursor,previous_end_utf16:this.previousEnd,max_chunk_bytes:this.maxBytes!,emitted_chunks:this.emitted}};
    }
  }
}

export async function *tokenChunkIterator(text:string,strategy:ChunkingStrategy={type:'auto'},inputByteLimit=8192,resume?:ChunkResume):AsyncGenerator<ResumableChunk> {
  const capacity=strategy.type==='auto'?800:strategy.static.max_chunk_size_tokens,overlap=strategy.type==='auto'?400:strategy.static.chunk_overlap_tokens;
  if(!Number.isInteger(capacity)||capacity<100||capacity>4096||!Number.isInteger(overlap)||overlap<0||overlap>capacity/2)throw new HttpError(400,'invalid_vector_store_chunking_strategy');
  yield* new Chunker(text,capacity,overlap,inputByteLimit,resume).iterate();
}
export async function tokenChunkRanges(text:string,strategy:ChunkingStrategy={type:'auto'},inputByteLimit=8192):Promise<TokenChunk[]> {
  const chunks:TokenChunk[]=[];for await(const result of tokenChunkIterator(text,strategy,inputByteLimit))chunks.push(result.chunk);return chunks;
}
