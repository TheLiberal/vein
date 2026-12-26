import { createServeHandler, type ServeHandlerOptions } from "./serve.js";

async function readRawBody(req: any): Promise<string | Uint8Array | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  if (typeof req.rawBody === "string" || req.rawBody instanceof Uint8Array) return req.rawBody;
  if (typeof req.body === "string" || req.body instanceof Uint8Array) return req.body;
  if (req.body === undefined && req.readable && !req.readableEnded) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
    }
    if (chunks.length > 0) {
      const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      return merged;
    }
  }
  return req.body == null ? undefined : JSON.stringify(req.body);
}

/**
 * Drop-in Express adapter (`import { serve } from 'inngest/express'`).
 */
export function serve(opts: ServeHandlerOptions) {
  const handlers = createServeHandler(opts);
  return async (req: any, res: any) => {
    const protocol = req.protocol || "http";
    const host = req.get?.("host") || req.headers?.host || "localhost";
    const url = `${protocol}://${host}${req.originalUrl || req.url}`;
    const body = await readRawBody(req);
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: body as any,
    });
    const webRes = await handlers.fetch(webReq);
    res.status(webRes.status);
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.send(await webRes.text());
  };
}
