import { stringifyJson } from './json.js';
import type { Value } from './provider.js';
import { encoder, HttpError } from './util.js';

const MAX_EVENTS = 65_536;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;

const bytes = (event: Value): number => encoder.encode(stringifyJson(event)).length;

export function appendResponseEvent(response: Value, fields: Value): Value {
  const sequence = Math.max((response.events.at(-1)?.sequence_number ?? -1) + 1, response.next_event_sequence ?? 0, response.event_sequence ?? 0);
  const event = { ...fields, sequence_number: sequence };
  delete event.obfuscation;
  const size = bytes(event);
  if (size > MAX_EVENT_BYTES) {
    response.stream_error = 'response_event_limit';
    throw new HttpError(429, 'response_event_limit');
  }
  let retainedBytes = response.event_bytes ?? response.events.reduce((total: number, entry: Value) => total + bytes(entry), 0);
  while (response.events.length && (response.events.length >= MAX_EVENTS || retainedBytes + size > MAX_EVENT_BYTES)) {
    const removed = response.events.splice(0, Math.ceil(response.events.length / 4));
    retainedBytes = Math.max(0, retainedBytes - removed.reduce((total: number, entry: Value) => total + bytes(entry), 0));
  }
  response.events.push(event);
  response.event_bytes = retainedBytes + size;
  response.event_sequence = sequence + 1;
  return event;
}

export function publishedSequence(response: Value, assumeStored = false): number {
  if (typeof response.published_sequence === 'number') return response.published_sequence;
  const count = response.published_events ?? (assumeStored ? response.events.length : 0);
  return response.events[Math.min(count, response.events.length) - 1]?.sequence_number ?? -1;
}

export function sequenceAfter(events: Value[], sequence: number): number {
  let low = 0, high = events.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (events[middle].sequence_number <= sequence) low = middle + 1; else high = middle;
  }
  return low;
}

export function publicationDelta(events: Value[], pending: Value[], previous: number, committed: number): Value[] {
  const first = events[0]?.sequence_number ?? Infinity;
  const evicted = pending.slice(sequenceAfter(pending, previous), sequenceAfter(pending, Math.min(committed, first - 1)));
  const retained = events.slice(sequenceAfter(events, previous), sequenceAfter(events, committed));
  return [...evicted, ...retained];
}

export function requireReplayCursor(response: Value, after: number): void {
  if (response.events[0]?.sequence_number > after + 1) throw new HttpError(410, 'event_cursor_expired', 'Event replay window expired; retrieve the complete response instead');
}
