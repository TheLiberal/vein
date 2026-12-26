import { cellToken, digest, verify } from "../route";
import { cors, issue, scope, subscription, validName } from "./realtime";

type Gateway = { DIRECTORY: string; EDGE_TOKEN: string; ROUTE_SECRET: string };
// Blood 0.5.0 uses the default 1 MiB HTTP request body limit.
export const connectLimit = 1024 * 1024;
export const operations = {
  "/fn/register": "PUT",
  "/v1/connect/poll": "POST",
  "/v1/connect/ack": "POST",
  "/v1/realtime/publish": "POST",
} as const;

// SDK baseUrl https://api.vein.run/t/{tenant} preserves its normal Bearer header.
export async function gateway(
  req: Request,
  env: Gateway,
  bounded: (req: Request) => Promise<any>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const prefix = url.pathname.match(/^\/t\/([^/]+)(\/.*)$/);
  const path = prefix?.[2] ?? url.pathname;
  const subscribe = path === "/realtime/subscribe",
    mint = path === "/realtime/token",
    connect = path === "/v1/connect";
  const realtime = subscribe || mint;
  if (!realtime && !connect && !Object.hasOwn(operations, path)) return;
  const fail = (status: number) =>
    new Response(null, { status, headers: realtime ? cors : {} });
  try {
    if (url.hostname !== "api.vein.run" || url.protocol !== "https:")
      return fail(403);
    if (realtime && req.method === "OPTIONS") return fail(204);
    const ws = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (
      req.method !==
        (subscribe || connect
          ? "GET"
          : mint
            ? "POST"
            : operations[path as keyof typeof operations]) ||
      (ws && !subscribe && !connect) ||
      (connect && !ws)
    )
      return fail(405);
    const bearer = req.headers
      .get("authorization")
      ?.match(/^Bearer (\S+)$/i)?.[1];
    // Browsers can supply ["vein", "vein.auth."+token] without logging a URL credential.
    const protocol = req.headers.get("sec-websocket-protocol");
    const browser =
      ws && subscribe && protocol?.match(/^vein,\s*vein\.auth\.([\w.-]+)$/);
    if (protocol && !browser) return fail(400);
    const grant = subscribe
      ? await subscription(
          browser ? browser[1] : (bearer ?? ""),
          env.ROUTE_SECRET,
        )
      : undefined;
    if (!grant && !/^[a-f0-9]{64}$/.test(bearer ?? "")) return fail(401);
    const tenant =
      prefix?.[1] ?? req.headers.get("x-vein-tenant") ?? grant?.tenant;
    if (
      !tenant ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tenant) ||
      [
        grant?.tenant,
        req.headers.get("x-vein-tenant"),
        url.searchParams.get("tenant"),
      ].some((id) => id != null && id !== tenant)
    )
      return fail(401);
    let data;
    // Stream large results and manifests. The agent authenticates before parsing
    // and enforces the engine limit even for chunked uploads.
    const streamBody = path === "/v1/connect/ack" || path === "/fn/register";
    if (streamBody && Number(req.headers.get("content-length")) > connectLimit)
      return fail(413);
    if (req.method !== "GET" && !streamBody) {
      try {
        data = await bounded(req);
      } catch (e) {
        return fail(e instanceof Response ? e.status : 400);
      }
      if (!data || typeof data !== "object" || Array.isArray(data))
        return fail(400);
    }
    const requested = mint ? scope(data) : undefined;
    const directory = await request(env.DIRECTORY + "/route", {
      method: "POST",
      headers: {
        authorization: "Bearer " + env.EDGE_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: tenant }),
      redirect: "manual",
      signal: AbortSignal.timeout(2500),
    });
    if (!directory.ok) return fail(directory.status === 404 ? 401 : 503);
    const { token } = (await directory.json()) as { token: string };
    const route = await verify(token, tenant, env.ROUTE_SECRET);
    const { epoch, version, origin } = route;
    const headers = new Headers({
      authorization:
        "Bearer " + (await cellToken(tenant, epoch, env.ROUTE_SECRET)),
      "x-vein-cell-epoch": String(epoch),
      "x-vein-credential-version": String(version),
      "x-inngest-env": grant?.env ?? req.headers.get("x-inngest-env") ?? "prod",
    });
    if (!validName(headers.get("x-inngest-env"))) return fail(400);
    if (grant) {
      if (
        grant.epoch !== epoch ||
        grant.version !== version ||
        grant.expires <= Date.now()
      )
        return fail(401);
      for (const [name, value] of url.searchParams) {
        if (
          (name === "channel" && value !== grant.channel) ||
          (name === "topic" && !grant.topics.includes(value)) ||
          (name === "env" && value !== grant.env)
        )
          return fail(403);
      }
      const after =
        req.headers.get("last-event-id") ??
        url.searchParams.get("after") ??
        "0";
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)))
        return fail(400);
      headers.set(
        "x-vein-subscription",
        JSON.stringify({ ...grant, after: Number(after) }),
      );
    } else headers.set("x-vein-signing-digest", await digest(bearer!));
    if (ws) headers.set("upgrade", "websocket");
    if (browser) headers.set("sec-websocket-protocol", "vein");
    if (data || streamBody) headers.set("content-type", "application/json");
    const response = await request(origin + path + "/" + tenant, {
      method: req.method,
      headers,
      body: streamBody ? req.body : data ? JSON.stringify(data) : undefined,
      redirect: "manual",
      signal: subscribe || ws ? undefined : AbortSignal.timeout(10000),
    });
    if (ws && response.status === 101) return response;
    if (!response.ok || ws) {
      await response.body?.cancel();
      return fail(
        [400, 401, 403, 404, 409, 413, 426, 429].includes(response.status)
          ? response.status
          : 503,
      );
    }
    if (requested) {
      await response.body?.cancel();
      return issue(route, requested, env.ROUTE_SECRET);
    }
    return new Response(response.body, {
      status: response.status,
      headers: subscribe
        ? { ...cors, "content-type": "text/event-stream" }
        : { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch (e) {
    return e instanceof Response ? e : fail(503);
  }
}
