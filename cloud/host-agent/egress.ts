import ip from "ipaddr.js";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
export function allowed(address: string) {
  if (!isIP(address)) return false;
  const a = ip.parse(address);
  return (
    a.range() === "unicast" &&
    (a.kind() === "ipv4" || a.match(ip.parse("2000::"), 3))
  );
}
type Policy = {
  tenant: string;
  epoch?: number;
  generation?: string;
  revision?: string;
  verified?: string[];
  url: string | null;
  concurrency: number | null;
  per_minute: number | null;
  headers: Record<string, string>;
};
export function syncHeaders(
  req: Request,
  policy: Policy,
): Record<string, string> {
  const target = req.headers.get("x-vein-target-url");
  if (
    req.method === "POST" &&
    policy.url &&
    target &&
    req.headers.has("x-inngest-signature")
  ) {
    const bypass = policy.headers["x-vercel-protection-bypass"];
    const urls = [policy.url, ...(policy.verified ?? [])];
    if (
      bypass &&
      urls.some((url) => {
        const prefix = url + (url.includes("?") ? "&" : "?") + "fnId=";
        return (
          target.startsWith(prefix) &&
          /^[^&#]+&stepId=step$/.test(target.slice(prefix.length))
        );
      })
    )
      return { "x-vercel-protection-bypass": bypass };
  }
  return req.method === "PUT" &&
    req.headers.get("x-vein-pull-sync") === "1" &&
    policy.url &&
    req.headers.get("x-vein-target-url") === policy.url
    ? policy.headers
    : {};
}
export async function forward(req: Request, policy: Policy) {
  const target = new URL(req.headers.get("x-vein-target-url") ?? "");
  if (
    !["POST", "PUT", "GET"].includes(req.method) ||
    target.protocol !== "https:" ||
    target.port ||
    target.username ||
    target.password ||
    target.hash
  )
    throw Error();
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const answers = await lookup(host, { all: true });
  if (!answers.length || answers.some((r) => !allowed(r.address)))
    throw Error();
  const data = await req.arrayBuffer();
  if (data.byteLength > 1048576) throw Error();
  const headers: Record<string, string> = {
    ...syncHeaders(req, policy),
    host: target.host,
    "content-type": "application/json",
  };
  req.headers.forEach((v, k) => {
    if (
      k.startsWith("x-inngest-") ||
      [
        "x-vein-cell-epoch",
        "x-vein-pull-sync",
        "x-vein-ownership-challenge",
      ].includes(k)
    )
      headers[k] = v;
  });
  return new Promise<Response>((resolve, reject) => {
    const out = request(
      {
        host: answers[0].address,
        servername: host,
        port: 443,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        agent: false,
        minVersion: "TLSv1.3",
        rejectUnauthorized: true,
        signal: AbortSignal.any([
          req.signal,
          AbortSignal.timeout(req.method === "POST" ? 300000 : 10000),
        ]),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(Error());
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("error", reject);
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > 1048576) {
            res.destroy();
            reject(Error());
          } else chunks.push(chunk);
        });
        res.on("end", () => {
          const h = new Headers();
          for (const k of [
            "content-type",
            "x-vein-ownership-proof",
            "x-vein-logs",
            "x-vein-logs-truncated",
            "x-inngest-no-retry",
            "x-inngest-signature",
            "retry-after",
          ])
            if (res.headers[k]) h.set(k, String(res.headers[k]));
          resolve(
            new Response(
              [204, 205, 304].includes(status) ? null : Buffer.concat(chunks),
              {
                status,
                headers: h,
              },
            ),
          );
        });
      },
    );
    out.on("error", reject);
    out.end(Buffer.from(data));
  });
}
// Include policy lookups, queued bodies, active sends and parked sockets in
// the same host budget. The slot comes from Caddy's remote address override.
export class Capacity {
  private used = 0;
  private slots = new Map<string, number>();
  constructor(private max = 2048) {}
  acquire(slot: string, limit = 300) {
    const n = this.slots.get(slot) ?? 0;
    if (n >= limit || this.used >= this.max) return;
    this.used++;
    this.slots.set(slot, n + 1);
    return () => {
      this.used--;
      const left = this.slots.get(slot)! - 1;
      if (left) this.slots.set(slot, left);
      else this.slots.delete(slot);
    };
  }
}
export class Limits {
  counts = new Map<string, number>();
  active = new Map<string, number>();
  // Engine dispatch is bounded at launch. Buffer bursts across a rate window
  // instead of spending function retries while the next window opens.
  async run(
    policy: Policy,
    send: () => Promise<Response>,
    wait?: () => Promise<void>,
  ) {
    const until = performance.now() + 240000;
    while (
      wait &&
      performance.now() < until &&
      ((this.counts.get(policy.tenant) ?? 0) >= (policy.per_minute ?? 300) ||
        (this.active.get(policy.tenant) ?? 0) >= (policy.concurrency ?? 300))
    )
      await wait();
    const id = policy.tenant,
      used = this.counts.get(id) ?? 0,
      n = this.active.get(id) ?? 0;
    if (used >= (policy.per_minute ?? 300) || n >= (policy.concurrency ?? 300))
      return new Response(null, { status: 429 });
    this.counts.set(id, used + 1);
    this.active.set(id, n + 1);
    try {
      return await send();
    } finally {
      const left = this.active.get(id)! - 1;
      if (left) this.active.set(id, left);
      else this.active.delete(id);
    }
  }
}
// Do not return an HTTP error to the engine during a ceiling change. Its
// shutdown closes the socket and requeues the undispatched claim.
export async function parkCallback(signal: AbortSignal) {
  if (!signal.aborted)
    await new Promise<void>((resolve) => {
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      const timer = setTimeout(done, 545000);
      signal.addEventListener("abort", done, { once: true });
    });
  return new Response(null, { status: 503 });
}
if (import.meta.main) {
  const limits = new Limits(),
    capacity = new Capacity(),
    callbacks = new Capacity();
  setInterval(() => limits.counts.clear(), 60000);
  Bun.serve({
    hostname: "127.0.0.1",
    port: 9091,
    idleTimeout: 0,
    maxRequestBodySize: 1048576,
    async fetch(req) {
      const ip = req.headers.get("x-slot") ?? "";
      if (!/^10\.77\.\d{1,3}\.2$/.test(ip))
        return new Response(null, { status: 403 });
      const release = capacity.acquire(ip);
      if (!release) return new Response(null, { status: 429 });
      let releaseCallback: (() => void) | undefined;
      try {
        async function assignment() {
          const r = await fetch("http://127.0.0.1:9093/" + ip, {
            redirect: "error",
            headers: {
              "x-inngest-run-id":
                req.method === "POST"
                  ? (req.headers.get("x-inngest-run-id") ?? "")
                  : "",
            },
            signal: AbortSignal.timeout(1000),
          });
          if (r.status === 202) return null;
          if (r.status === 429 || r.status === 400)
            throw new Response(null, { status: r.status });
          if (!r.ok) throw Error();
          return (await r.json()) as Policy;
        }
        const policy = await assignment();
        if (!policy) return await parkCallback(req.signal);
        if (req.method === "POST") {
          releaseCallback = callbacks.acquire(
            ip,
            Math.min(policy.concurrency ?? 300, policy.per_minute ?? 300),
          );
          if (!releaseCallback) return new Response(null, { status: 429 });
        }
        let queued = false;
        return await limits.run(
          policy,
          async () => {
            if (queued) {
              const latest = await assignment();
              if (!latest) return parkCallback(req.signal);
              if (
                latest.generation !== policy.generation ||
                latest.tenant !== policy.tenant ||
                latest.epoch !== policy.epoch ||
                req.signal.aborted
              )
                throw Error();
              return forward(req, latest);
            }
            return forward(req, policy);
          },
          req.method === "POST"
            ? async () => {
                queued = true;
                if (req.signal.aborted) throw Error();
                await Bun.sleep(250);
              }
            : undefined,
        );
      } catch (e) {
        return e instanceof Response ? e : new Response(null, { status: 502 });
      } finally {
        releaseCallback?.();
        release();
      }
    },
  });
}
