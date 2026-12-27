export interface EncryptedPayload {
  __vein_enc_v1: true;
  iv: string;
  ct: string;
}

const bytes = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0));
const base64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(
    Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (n) =>
      String.fromCharCode(n),
    ).join(""),
  );
const encode = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));

export function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).__vein_enc_v1 === true
  );
}

export function importSecret(value: string): Promise<CryptoKey> {
  const s = value.trim();
  const raw = /^[a-f0-9]{64}$/i.test(s)
    ? Uint8Array.from(s.match(/../g) ?? [], (n) => parseInt(n, 16))
    : bytes(s);
  if (raw.length !== 32) {
    throw new Error("Enter a 32-byte key in hex or base64.");
  }
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "decrypt",
    "encrypt",
  ]);
}

const algorithm = (iv: Uint8Array, context: string[]): AesGcmParams => ({
  name: "AES-GCM",
  iv: iv as BufferSource,
  additionalData: encode(["__vein_enc_v1", ...context]),
});

export async function openPayload(
  key: CryptoKey,
  value: EncryptedPayload,
  context: string[],
): Promise<unknown> {
  const iv = bytes(value.iv);
  if (
    iv.length !== 12 ||
    value.__vein_enc_v1 !== true ||
    Object.keys(value).length !== 3
  ) {
    throw new Error("Invalid encrypted payload");
  }
  const plain = await crypto.subtle.decrypt(
    algorithm(iv, context),
    key,
    bytes(value.ct),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

export async function sealPayload(
  key: CryptoKey,
  value: unknown,
  context: string[],
): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    algorithm(iv, context),
    key,
    encode(value),
  );
  return { __vein_enc_v1: true, iv: base64(iv), ct: base64(ct) };
}

export function eventContext(e: { name: string; id: string }): string[] {
  return ["event.data", e.name, e.id];
}
