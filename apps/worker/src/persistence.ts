import { parseJson, stringifyJson } from './json.js';

const CHUNK_BYTES = 256 * 1024;
const BATCH_KEYS = 128;
const BATCH_BYTES = 4 * 1024 * 1024;

type Index = { generation: string; chunks: number; bytes?: number };
type ChunkStore = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
type Entry = {
  index: Index;
  parts: Uint8Array[];
  bytes: number;
};
type Chunk = { key: string; entry: Entry; length?: number };

function corrupt(): never {
  throw new Error('session_storage_corrupt');
}

function indexOf(value: unknown): Index {
  if (value === null || typeof value !== 'object') return corrupt();
  const { generation, chunks, bytes } = value as Partial<Index>;
  if (typeof generation !== 'string' || typeof chunks !== 'number' || !Number.isSafeInteger(chunks)
      || chunks < 0 || !Number.isSafeInteger(chunks * CHUNK_BYTES)) return corrupt();
  if (bytes != null && (!Number.isSafeInteger(bytes) || bytes < 0 || Math.ceil(bytes / CHUNK_BYTES) !== chunks)) return corrupt();
  return { generation, chunks, bytes: bytes ?? undefined };
}

function chunkKey(key: string, index: Index, part: number): string {
  return `${key}:${index.generation}:${part}`;
}

async function readBatch(storage: ChunkStore, batch: Chunk[]): Promise<void> {
  const values = await storage.get<unknown>(batch.map(chunk => chunk.key));
  for (const { entry, key, length } of batch) {
    const wire = values.get(key);
    if (wire === undefined) throw new Error('session_chunk_missing');
    if ((!Array.isArray(wire) && !(wire instanceof Uint8Array))
        || wire.length > CHUNK_BYTES || (length !== undefined && wire.length !== length)) return corrupt();
    let bytes: Uint8Array;
    if (wire instanceof Uint8Array) bytes = wire;
    else {
      bytes = new Uint8Array(wire.length);
      for (let i = 0; i < wire.length; i++) {
        const byte: unknown = wire[i];
        if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) return corrupt();
        bytes[i] = byte;
      }
    }
    entry.parts.push(bytes);
    entry.bytes += bytes.length;
  }
}

function join(entry: Entry | undefined): Uint8Array | undefined {
  if (!entry) return undefined;
  if (entry.parts.length === 1) return entry.parts[0];
  const bytes = new Uint8Array(entry.bytes);
  let offset = 0;
  for (const chunk of entry.parts) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function readManyChunks(storage: ChunkStore, keys: readonly string[]): Promise<(Uint8Array | undefined)[]> {
  const entries: (Entry | undefined)[] = [];
  for (let start = 0; start < keys.length; start += BATCH_KEYS) {
    const group = keys.slice(start, start + BATCH_KEYS);
    const indices = await storage.get<unknown>(group);
    for (const key of group) {
      const raw = indices.get(key);
      if (raw === undefined) { entries.push(undefined); continue; }
      const index = indexOf(raw);
      entries.push({ index, parts: [], bytes: 0 });
    }
  }

  let batch: Chunk[] = [], weight = 0;
  for (const [position, entry] of entries.entries()) {
    if (!entry) continue;
    const { index } = entry;
    for (let part = 0; part < index.chunks; part++) {
      const length = part + 1 < index.chunks ? CHUNK_BYTES
        : index.bytes === undefined ? undefined : index.bytes - part * CHUNK_BYTES;
      const next = length ?? CHUNK_BYTES;
      if (batch.length === BATCH_KEYS || weight + next > BATCH_BYTES) {
        await readBatch(storage, batch);
        batch = [];
        weight = 0;
      }
      batch.push({ key: chunkKey(keys[position], index, part), entry, length });
      weight += next;
    }
  }
  if (batch.length) await readBatch(storage, batch);
  return entries.map(join);
}

export async function readChunks(storage: ChunkStore, key: string): Promise<Uint8Array | undefined> {
  return (await readManyChunks(storage, [key]))[0];
}

async function deleteGeneration(storage: ChunkStore, key: string, index: Index): Promise<void> {
  for (let start = 0; start < index.chunks; start += BATCH_KEYS) {
    const end = Math.min(start + BATCH_KEYS, index.chunks);
    await storage.delete(Array.from({ length: end - start }, (_, part) => chunkKey(key, index, start + part)));
  }
}

export async function writeChunks(storage: ChunkStore, key: string, bytes: Uint8Array): Promise<void> {
  const index: Index = { generation: crypto.randomUUID().replaceAll('-', ''), chunks: Math.ceil(bytes.length / CHUNK_BYTES), bytes: bytes.length };
  let part = 0;
  for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
    // The Rust reader deserializes byte sequences from ordinary JS arrays.
    await storage.put(chunkKey(key, index, part++), Array.from(bytes.subarray(start, start + CHUNK_BYTES)));
  }
  const raw = await storage.get<unknown>(key);
  const previous = raw === undefined ? undefined : indexOf(raw);
  // Publish the index last so interrupted writes leave the old generation reachable.
  await storage.put(key, index);
  if (previous) await deleteGeneration(storage, key, previous);
}

export async function deleteChunks(storage: ChunkStore, key: string): Promise<boolean> {
  const previous = await storage.get<unknown>(key);
  if (previous === undefined) return false;
  const index = indexOf(previous);
  await storage.delete(key);
  await deleteGeneration(storage, key, index);
  return true;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export async function readChunkJson<T>(storage: ChunkStore, key: string): Promise<T | undefined> {
  const bytes = await readChunks(storage, key);
  return bytes === undefined ? undefined : parseJson<T>(decoder.decode(bytes));
}

export function writeChunkJson<T>(storage: ChunkStore, key: string, value: T): Promise<void> {
  return writeChunks(storage, key, encoder.encode(stringifyJson(value)));
}

