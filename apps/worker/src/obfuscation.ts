import { cloneJson, numberSource } from "./json.js";

export type ObfuscationSeed = readonly number[] | Uint8Array;
type Event = Record<string, unknown>;
type ResponseEntropy = {
  id: string;
  obfuscation_seed?: ObfuscationSeed | null;
};
const encoder = new TextEncoder();
const prefix = encoder.encode("agents.responses.obfuscation.v1\0");
const maxU64 = 18446744073709551615n;

// Preserve the UUID-v4-derived seed layout used by existing Rust responses.
export function generateObfuscationSeed(): number[] {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  for (const offset of [0, 16]) {
    bytes[offset + 6] = (bytes[offset + 6]! & 0x0f) | 0x40;
    bytes[offset + 8] = (bytes[offset + 8]! & 0x3f) | 0x80;
  }
  return Array.from(bytes);
}

function seedBytes(seed: ObfuscationSeed): Uint8Array {
  if (
    seed.length !== 32 ||
    Array.from(seed).some(
      (byte) => !Number.isInteger(byte) || byte < 0 || byte > 255,
    )
  ) {
    throw new Error("response_obfuscation_seed_corrupt");
  }
  return Uint8Array.from(seed);
}

function sequence(event: Event): bigint | undefined {
  const value = event.sequence_number;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    return;
  const source = numberSource(event, "sequence_number") ?? String(value);
  if (!/^\d+$/.test(source)) return;
  const integer = BigInt(source);
  return integer <= maxU64 ? integer : undefined;
}

export class Obfuscation {
  readonly #key: Promise<CryptoKey>;
  readonly #response: Uint8Array;

  constructor(seed: ObfuscationSeed, responseId: string) {
    this.#key = crypto.subtle.importKey(
      "raw",
      seedBytes(seed),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    this.#response = encoder.encode(responseId);
  }

  async project<T extends Event>(event: T, enabled = true): Promise<T> {
    const projected = cloneJson(event);
    if (
      !enabled ||
      typeof event.type !== "string" ||
      !event.type.endsWith(".delta")
    ) {
      delete projected.obfuscation;
      return projected;
    }
    if (typeof event.obfuscation === "string") return projected;
    const serial = sequence(event);
    if (serial === undefined) return projected;
    const input = new Uint8Array(prefix.length + 8 + this.#response.length + 8);
    const integers = new DataView(input.buffer);
    input.set(prefix);
    integers.setBigUint64(prefix.length, BigInt(this.#response.length));
    input.set(this.#response, prefix.length + 8);
    integers.setBigUint64(input.length - 8, serial);
    const digest = new Uint8Array(
      await crypto.subtle.sign("HMAC", await this.#key, input),
    );
    const length = 16 + (digest[0]! % 17);
    const padding = Array.from(digest, (byte) =>
      byte.toString(16).padStart(2, "0"),
    )
      .join("")
      .slice(0, length);
    Object.assign(projected, { obfuscation: padding });
    return projected;
  }
}

export async function responseObfuscation(
  storage: DurableObjectStorage,
  response: ResponseEntropy,
): Promise<Obfuscation> {
  if (response.obfuscation_seed)
    return new Obfuscation(response.obfuscation_seed, response.id);
  const key = `response-obfuscation:${response.id}`;
  const seed = await storage.transaction(async (transaction) => {
    const saved = await transaction.get<number[]>(key);
    if (saved) return saved;
    const created = generateObfuscationSeed();
    await transaction.put(key, created);
    return created;
  });
  return new Obfuscation(seed, response.id);
}

export { responseObfuscation as ensureObfuscation };
