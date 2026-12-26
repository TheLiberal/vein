import { wireEvents } from "./inputs.js";
import { NonRetriableError } from "./errors.js";
import { InngestMiddleware } from "./middleware.js";
import type { EventPayload } from "./types.js";

export interface EncryptionMiddlewareOptions {
  /** Exactly 32 random bytes, as hex, standard base64, or a Uint8Array. */
  key: string | Uint8Array;
}

function base64(bytes: Uint8Array) {
  let s = "";
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s);
}

function decode(value: string) {
  if (typeof value !== "string") throw new Error("Expected base64");
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  if (base64(bytes) !== value) throw new Error("Invalid base64");
  return bytes;
}

function keyBytes(key: EncryptionMiddlewareOptions["key"]) {
  if (key instanceof Uint8Array && key.length === 32) return new Uint8Array(key);
  if (typeof key === "string") {
    const value = key.trim();
    if (/^[\da-f]{64}$/i.test(value)) {
      return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
    }
    if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) return decode(value.padEnd(44, "="));
  }
  throw new Error("AES-256 key must be exactly 32 bytes (hex, base64 or Uint8Array)");
}

const utf8 = new TextEncoder();
const aad = (...fields: unknown[]) => utf8.encode(JSON.stringify(["__vein_enc_v1", ...fields]));

/** Encrypts event data and SDK-produced StepRun values. Metadata, errors and final outputs are public. */
export function encryptionMiddleware(opts: EncryptionMiddlewareOptions): InngestMiddleware {
  const bytes = keyBytes(opts.key);
  let key: Promise<CryptoKey> | undefined;
  const getKey = () => key ??= crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);

  async function encrypt(value: unknown, additionalData: Uint8Array<ArrayBuffer>) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = utf8.encode(JSON.stringify(value));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, await getKey(), plaintext);
    return { __vein_enc_v1: true, iv: base64(iv), ct: base64(new Uint8Array(ct)) };
  }

  async function decrypt(value: any, additionalData: Uint8Array<ArrayBuffer>) {
    try {
      if (value?.__vein_enc_v1 !== true || Object.keys(value).length !== 3) throw new Error();
      const iv = decode(value.iv);
      const ct = decode(value.ct);
      if (iv.length !== 12 || ct.length < 16) throw new Error();
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, await getKey(), ct);
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw new NonRetriableError("Missing or invalid encrypted payload");
    }
  }

  // Events are produced before a run exists and may fan out to multiple functions.
  async function event(e: EventPayload) {
    if (!e?.id || !e.name) throw new NonRetriableError("Missing encrypted event identity");
    return { ...e, data: await decrypt(e.data, aad("event.data", e.name, e.id)) };
  }

  return new InngestMiddleware({
    name: "vein-e2e-encryption",
    init: () => ({
      onSendEvent: () => ({
        encryptPayloads: async ({ payloads }) => ({
          payloads: await Promise.all(wireEvents(payloads).map(async p => {
            const id = p.id?.trim() ? p.id : crypto.randomUUID();
            return { ...p, id, data: await encrypt(p.data === undefined ? {} : p.data, aad("event.data", p.name, id)) };
          })),
        }),
      }),
      onFunctionRun: ({ ctx, fn }) => {
        const runId = ctx.runId;
        if (typeof runId !== "string" || !runId.trim()) {
          throw new NonRetriableError("Missing encrypted step run ID");
        }
        const triggers = new Set(fn.opts.triggers?.map((t: { event?: string }) => t.event));
        const triggerEvent = (input: EventPayload) => {
          if (!triggers.has(input?.name)) throw new NonRetriableError("Unexpected encrypted event type");
          return event(input);
        };
        const context = (id: string) => {
          return aad("step.data", fn.id(fn.client.id), runId, id);
        };
        return {
          stepCodec: {
            encode: (id, value) => encrypt(value, context(id)),
            decode: (id, value) => decrypt(value, context(id)),
            event,
          },
          transformInput: async () => ({
            ctx: { event: await triggerEvent(ctx.event), events: await Promise.all(ctx.events.map(triggerEvent)) },
          }),
        };
      },
    }),
  });
}
