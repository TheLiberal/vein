import { createServeHandler, type ServeHandlerOptions } from "./serve.js";

/**
 * Drop-in Express adapter (`import { serve } from 'inngest/express'`).
 */
export function serve(opts: ServeHandlerOptions) {
  const handlers = createServeHandler(opts);
  return async (req: any, res: any) => {
    const protocol = req.protocol || "http";
    const host = req.get?.("host") || req.headers?.host || "localhost";
    const url = `${protocol}://${host}${req.originalUrl || req.url}`;
    const body =
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : typeof req.body === "string"
          ? req.body
          : JSON.stringify(req.body ?? {});
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers,
      body,
    });
    const webRes = await handlers.fetch(webReq);
    res.status(webRes.status);
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.send(await webRes.text());
  };
}
