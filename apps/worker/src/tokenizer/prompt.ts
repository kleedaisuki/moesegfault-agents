// Ported from DeepSeek recipe 935817c66f5d6e64838f419692545f06787e485f (MIT; assets/deepseek/LICENSE-RECIPE).
import { numberSource, recipeNumber, compareJsonKeys } from '../json.js';
const orderedMaps = new WeakSet<object>();
export function markOrderedMap(value: object): void { orderedMaps.add(value); }
export function recipeKeys(value: object): string[] { const keys=Object.keys(value);return orderedMaps.has(value)?keys.sort(compareJsonKeys):keys; }
export interface Fragment { text: string; special: boolean }
export class Prompt {
  readonly parts: Fragment[] = [];
  plain(text: string): this {
    if (!text) return this;
    const last = this.parts.at(-1);
    if (last && !last.special) last.text += text;
    else this.parts.push({ text, special: false });
    return this;
  }
  special(text: string): this { this.parts.push({ text, special: true }); return this; }
  append(other: Prompt): this { for (const part of other.parts) part.special ? this.special(part.text) : this.plain(part.text); return this; }
  template(text: string): this {
    let start = 0;
    const special = /<｜(?:begin▁of▁sentence|end▁of▁sentence|System|User|Assistant|latest_reminder|image|ref|\/ref|box|\/box|point|\/point|polygon|\/polygon)｜>|<\/?think>|｜DSML｜/g;
    for (const match of text.matchAll(special)) { this.plain(text.slice(start, match.index)); this.special(match[0]); start = match.index! + match[0].length; }
    return this.plain(text.slice(start));
  }
  assistant(text: string): this {
    let start = 0;
    for (const match of text.matchAll(/<｜\/?(?:ref|box|point|polygon)｜>/g)) { this.plain(text.slice(start, match.index)); this.special(match[0]); start = match.index! + match[0].length; }
    return this.plain(text.slice(start));
  }
  text(): string { return this.parts.map(part => part.text).join(''); }
  empty(): boolean { return this.parts.length === 0; }
}

function renderJson(value: unknown, python: boolean, source: string | undefined, spaces: boolean): string {
  const comma=spaces?', ':',',colon=spaces?': ':':';
  if (Array.isArray(value)) return `[${value.map((item,index)=>renderJson(item,python,numberSource(value,index),spaces)).join(comma)}]`;
  if (value !== null && typeof value === 'object') return `{${recipeKeys(value).map(key=>`${JSON.stringify(key)}${colon}${renderJson((value as Record<string,unknown>)[key],python,numberSource(value,key),spaces)}`).join(comma)}}`;
  if (typeof value === 'number') return recipeNumber(value,source,python);
  return JSON.stringify(value);
}
export function spaced(value: unknown, python = true, source?: string): string {return renderJson(value,python,source,true);}
export function compactRecipe(value: unknown): string {return renderJson(value,false,undefined,false);}
