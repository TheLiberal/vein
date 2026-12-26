import type { Route } from "../route";

export const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, X-Vein-Tenant, Last-Event-ID",
  "cache-control": "no-store",
};
export const validName = (s: unknown): s is string =>
  typeof s === "string" && /^[\w:-][\w.:-]{0,127}$/.test(s);

export type Scope = {
  channel: string;
  topics: string[];
  env: string;
};
export function scope(data: any): Scope {
  const { channel, topics = [data?.topic], env = "prod" } = data ?? {};
  if (
    !validName(channel) ||
    !validName(env) ||
    !Array.isArray(topics) ||
    !topics.length ||
    topics.length > 16 ||
    !topics.every(validName)
  )
    throw new Response(null, { status: 400, headers: cors });
  return { channel, topics, env };
}

const bytes = new TextEncoder();
const encode = (s: string) =>
  btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = (s: string) => atob(s.replaceAll("-", "+").replaceAll("_", "/"));
async function key(secret: string) {
  if (secret.length < 32) throw Error();
  return crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export type Subscription = Scope &
  Pick<Route, "tenant" | "version" | "epoch" | "expires">;
export async function issue(
  { tenant, version, epoch }: Route,
  grant: Scope,
  secret: string,
) {
  const expires = Date.now() + 60000;
  const data = encode(
    JSON.stringify({ ...grant, tenant, version, epoch, expires }),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key(secret),
    bytes.encode("subscribe:" + data),
  );
  return Response.json(
    {
      token:
        data + "." + encode(String.fromCharCode(...new Uint8Array(signature))),
      expires,
    },
    { headers: cors },
  );
}
export async function subscription(
  token: string,
  secret: string,
): Promise<Subscription> {
  try {
    if (!/^[\w-]{1,4096}\.[\w-]{43}$/.test(token)) throw Error();
    const [data, tag] = token.split(".");
    const mac = decode(tag);
    if (
      encode(mac) !== tag ||
      !(await crypto.subtle.verify(
        "HMAC",
        await key(secret),
        Uint8Array.from(mac, (c) => c.charCodeAt(0)),
        bytes.encode("subscribe:" + data),
      ))
    )
      throw Error();
    const claims = JSON.parse(decode(data));
    if (!(claims.expires > Date.now())) throw Error();
    return claims;
  } catch {
    throw new Response(null, { status: 401, headers: cors });
  }
}

// Blood pages contain all topics. Advance past filtered rows without emitting them.
export async function streamMessages(
  grant: Scope,
  after: number,
  active: () => boolean,
  read: (path: string) => Promise<Response>,
  send: (message: any) => void,
) {
  while (active()) {
    const response = await read(
      "/v1/realtime/messages/" + grant.channel + "?after=" + after,
    );
    if (!response.ok) throw Error();
    const { messages } = (await response.json()) as { messages: any[] };
    for (const row of messages) {
      if (!active()) return;
      if (!Number.isSafeInteger(row.id) || row.id <= after) throw Error();
      after = row.id;
      if (row.channel === grant.channel && grant.topics.includes(row.topic))
        send(row);
    }
    await Bun.sleep(messages.length === 100 ? 25 : 750);
  }
}
