import type { EventPayload } from "./types.js";

// Run serializers on their original receivers, including private and hidden
// state. No caller-supplied serializer may run again on encrypted data.
export function wireEvents(payload: EventPayload | EventPayload[]): EventPayload[] {
  const events = JSON.parse(JSON.stringify(Array.isArray(payload) ? payload : [payload]));
  if (!Array.isArray(events) || events.some(item => typeof item?.name !== "string" || !item.name)) {
    throw new TypeError("Invalid serialized event");
  }
  return events;
}

export function isRecord(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Copy mutable containers without stripping class prototypes or rejecting
// properties that JSON serialization would omit.
export function copyInput<T>(value: T, seen = new WeakMap<object, any>()): T {
  if (value instanceof Date && value.toJSON === Date.prototype.toJSON) return new Date(value.getTime()) as T;
  if (value instanceof URL && value.toJSON === URL.prototype.toJSON) return new URL(value.href) as T;
  if (!Array.isArray(value) && !isRecord(value)) return value;
  if (typeof (value as any).toJSON === "function") return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: copyInput(item, seen), enumerable: true, writable: true, configurable: true,
    });
  }
  return copy;
}
