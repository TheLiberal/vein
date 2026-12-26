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

// Callback options may carry symbol brands, hidden metadata and lazy getters.
// Copy data properties without evaluating accessors or losing descriptors.
export function copyInput<T>(value: T, seen = new WeakMap<object, any>()): T {
  if (value instanceof Headers && Object.getPrototypeOf(value) === Headers.prototype) return new Headers(value) as T;
  if (value instanceof Date && Object.getPrototypeOf(value) === Date.prototype &&
      !Object.hasOwn(value, "toJSON") && !Object.hasOwn(value, "toISOString")) return new Date(value.getTime()) as T;
  if (value instanceof URL && Object.getPrototypeOf(value) === URL.prototype &&
      !Object.hasOwn(value, "toJSON")) return new URL(value.href) as T;
  if (!Array.isArray(value) && !isRecord(value)) return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    if ("value" in descriptor) descriptor.value = copyInput(descriptor.value, seen);
    Object.defineProperty(copy, key, descriptor);
  }
  return copy;
}
