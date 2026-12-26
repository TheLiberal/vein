export function isRecord(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Copy mutable containers without stripping class prototypes or rejecting
// properties that JSON serialization would omit. Middleware still sees Dates.
export function copyInput<T>(value: T, seen = new WeakMap<object, any>()): T {
  if (value instanceof Date && value.toJSON === Date.prototype.toJSON) return new Date(value.getTime()) as T;
  if (value instanceof URL && value.toJSON === URL.prototype.toJSON) return new URL(value.href) as T;
  if (!Array.isArray(value) && !isRecord(value)) return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: copyInput(item, seen), enumerable: true, writable: true, configurable: true,
    });
  }
  // A non-enumerable serializer can redact fields that must never go on the wire.
  if (!Object.hasOwn(copy, "toJSON") && typeof (value as any).toJSON === "function") {
    Object.defineProperty(copy, "toJSON", { value: (value as any).toJSON });
  }
  return copy;
}
