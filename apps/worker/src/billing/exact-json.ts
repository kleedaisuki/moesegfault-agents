import { numberSource, parseJson } from "../json.js";

/** Keep native JSON number spellings while rounding billed USD from its original decimal. */
export function parseProviderJson(text: string): any {
  const value = parseJson<any>(text);
  for (const usage of [
    value?.usage,
    value?.response?.usage,
    value?.message?.usage,
  ]) {
    if (usage && typeof usage.cost === "number")
      usage.cost = numberSource(usage, "cost") ?? String(usage.cost);
  }
  return value;
}
