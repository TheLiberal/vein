import { types } from "node:util";
import { isRecord } from "./inputs.js";

// Callback options may carry symbol brands, hidden metadata and lazy getters.
// Copy data properties without evaluating accessors or losing descriptors.
export function copyInput<T>(value: T, seen = new WeakMap<object, any>()): T {
  if (value === null || typeof value !== "object" || types?.isProxy?.(value)) return value;
  if (value instanceof Headers && Object.getPrototypeOf(value) === Headers.prototype) return new Headers(value) as T;
  if (value instanceof Date && Object.getPrototypeOf(value) === Date.prototype &&
      !Object.hasOwn(value, "toJSON") && !Object.hasOwn(value, "toISOString")) return new Date(value.getTime()) as T;
  if (value instanceof URL && Object.getPrototypeOf(value) === URL.prototype &&
      !Object.hasOwn(value, "toJSON")) return new URL(value.href) as T;
  if (Array.isArray(value) ? Object.getPrototypeOf(value) !== Array.prototype : !isRecord(value)) return value;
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
