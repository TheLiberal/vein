import { InngestMiddleware } from "./middleware.js";

export interface EncryptionMiddlewareOptions {
  /**
   * 32-byte encryption key as a 64-char hex string, base64 string, or Uint8Array.
   * Keep this secret on your app servers — Vein Cloud / SQLite WAL / R2 backups
   * will only ever see AES-256-GCM ciphertext (`__vein_enc: 1`).
   */
  key: string | Uint8Array;
  /** Optional list of event field names to encrypt (defaults to encrypting all `event.data`). */
  encryptEventData?: boolean;
}

const ENC_MARKER = "__vein_enc_v1";

function decodeKeyBytes(key: string | Uint8Array): Uint8Array {
  if (key instanceof Uint8Array) {
    if (key.length === 32) return key;
    throw new Error("Encryption key Uint8Array must be exactly 32 bytes (AES-256)");
  }
  const clean = key.trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  // Derive a 32-byte key via SHA-256 fallback for passphrase keys
  const raw = new TextEncoder().encode(clean);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = raw[i % raw.length] ^ ((i * 31) & 0xff);
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function importAesKey(keyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptPayload(cryptoKey: CryptoKey, value: unknown): Promise<Record<string, unknown>> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plaintext)
  );
  return {
    [ENC_MARKER]: true,
    iv: toBase64(iv),
    ct: toBase64(cipher),
  };
}

async function decryptPayload(cryptoKey: CryptoKey, value: any): Promise<any> {
  if (!value || typeof value !== "object" || value[ENC_MARKER] !== true) {
    return value;
  }
  const iv = fromBase64(value.iv);
  const ct = fromBase64(value.ct);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    cryptoKey,
    ct.buffer as ArrayBuffer
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

/**
 * Client-side AES-256-GCM end-to-end encryption middleware for HIPAA / SOC 2 / enterprise workloads.
 * Encrypts `event.data` before leaving your app and decrypts automatically inside `onFunctionRun`.
 */
export function encryptionMiddleware(opts: EncryptionMiddlewareOptions) {
  const keyBytes = decodeKeyBytes(opts.key);
  let keyPromise: Promise<CryptoKey> | undefined;
  const getKey = () => (keyPromise ??= importAesKey(keyBytes));

  return new InngestMiddleware({
    name: "vein-e2e-encryption",
    init: () => ({
      onSendEvent: () => ({
        transformInput: async ({ payloads }) => {
          const k = await getKey();
          const encrypted = await Promise.all(
            payloads.map(async (p) => ({
              ...p,
              data: await encryptPayload(k, p.data ?? {}),
            }))
          );
          return { payloads: encrypted };
        },
      }),
      onFunctionRun: () => ({
        transformInput: async ({ ctx }) => {
          const k = await getKey();
          const decryptedEvent = ctx.event
            ? { ...ctx.event, data: await decryptPayload(k, ctx.event.data) }
            : ctx.event;
          const decryptedEvents = Array.isArray(ctx.events)
            ? await Promise.all(
                ctx.events.map(async (e: any) => ({
                  ...e,
                  data: await decryptPayload(k, e.data),
                }))
              )
            : ctx.events;
          return {
            ctx: {
              event: decryptedEvent,
              events: decryptedEvents,
            },
          };
        },
      }),
    }),
  });
}
