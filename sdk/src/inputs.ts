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
