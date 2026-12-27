const bytes = new TextEncoder();
export const digest = async (s: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.encode(s))),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
export type Route = {
  tenant: string;
  version: number;
  epoch: number;
  origin: string;
  keys: string[];
  expires: number;
};
async function key(secret: string) {
  if (secret.length < 32) throw Error("missing route secret");
  return crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function sign(route: Route, secret: string) {
  const data = btoa(JSON.stringify(route));
  return (
    data +
    "." +
    btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.sign(
            "HMAC",
            await key(secret),
            bytes.encode(data),
          ),
        ),
      ),
    )
  );
}
export async function verify(
  token: string,
  tenant: string,
  secret: string,
  allowStale = false,
): Promise<Route> {
  const [data, mac] = token.split(".");
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await key(secret),
      Uint8Array.from(atob(mac), (x) => x.charCodeAt(0)),
      bytes.encode(data),
    ))
  )
    throw Error("bad signature");
  const r = JSON.parse(atob(data));
  if (
    r.tenant !== tenant ||
    !(
      r.expires > Date.now() - (allowStale ? 120000 : 0) &&
      r.expires <= Date.now() + 60000
    ) ||
    new URL(r.origin).protocol !== "https:"
  )
    throw Error("invalid route");
  return r;
}

// Reject fabricated credentials before instantiating a per-tenant object.
export async function sealEventKey(raw: string, secret: string) {
  const tag = await crypto.subtle.sign(
    "HMAC",
    await key(secret),
    bytes.encode("ingest:" + raw),
  );
  return (
    raw +
    "." +
    Array.from(new Uint8Array(tag), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")
  );
}
export async function validEventKey(raw: string, mac: string, secret: string) {
  return crypto.subtle.verify(
    "HMAC",
    await key(secret),
    Uint8Array.from(mac.match(/../g) ?? [], (x) => parseInt(x, 16)),
    bytes.encode("ingest:" + raw),
  );
}

export async function cellToken(tenant: string, epoch: number, secret: string) {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await key(secret),
    bytes.encode("cell:" + tenant + ":" + epoch),
  );
  return Array.from(new Uint8Array(mac), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export type ImportPolicy = {
  action: "import" | "activate" | "status";
  operation: string;
  limit: number;
  bytes: number;
  replace: boolean;
};
export type ManagementGrantPayload = {
  importPolicy?: ImportPolicy;
  tenant: string;
  epoch: number;
  scope: "read" | "write" | "owner";
  expires: number;
};

export async function signManagementGrant(
  grant: ManagementGrantPayload,
  adminSecret: string,
) {
  const data = btoa(JSON.stringify(grant));
  const mac = await crypto.subtle.sign(
    "HMAC",
    await key(adminSecret),
    bytes.encode("manage:" + data),
  );
  return (
    data +
    "." +
    Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    )
  );
}

export async function verifyManagementGrant(
  token: string,
  tenant: string,
  epoch: number,
  adminSecret: string,
  claims?: { importPolicy?: ImportPolicy },
): Promise<"read" | "write" | "owner" | null> {
  const [data, mac, extra] = token.split(".");
  if (!data || !mac || extra !== undefined || !/^[a-f0-9]{64}$/.test(mac))
    return null;
  const ok = await crypto.subtle.verify(
    "HMAC",
    await key(adminSecret),
    Uint8Array.from(mac.match(/../g) ?? [], (x) => parseInt(x, 16)),
    bytes.encode("manage:" + data),
  );
  if (!ok) return null;
  let parsed: ManagementGrantPayload;
  try {
    parsed = JSON.parse(atob(data));
  } catch {
    return null;
  }
  if (
    parsed.tenant !== tenant ||
    parsed.epoch !== epoch ||
    !["read", "write", "owner"].includes(parsed.scope) ||
    !(parsed.expires > Date.now() && parsed.expires <= Date.now() + 90000)
  )
    return null;
  if (claims) claims.importPolicy = parsed.importPolicy;
  return parsed.scope;
}

// The edge and host must agree on which dispatch controls require write grants.
export function dispatchControl(path: string) {
  return /^\/v1\/(functions\/(pause|unpause)|runs\/[\w-]{1,128}\/rewind)$/.test(path);
}
