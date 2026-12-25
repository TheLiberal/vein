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
export async function forward(req: Request) {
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
        signal: AbortSignal.timeout(req.method === "POST" ? 300000 : 10000),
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
if (import.meta.main) {
  const counts = new Map<string, number>();
  setInterval(() => counts.clear(), 60000);
  Bun.serve({
    hostname: "127.0.0.1",
    port: 9091,
    maxRequestBodySize: 1048576,
    fetch(req) {
      const tenant = req.headers.get("x-slot") ?? "";
      const used = counts.get(tenant) ?? 0;
      if (!tenant || used >= 300) return new Response(null, { status: 429 });
      counts.set(tenant, used + 1);
      return forward(req).catch(() => new Response(null, { status: 502 }));
    },
  });
}
