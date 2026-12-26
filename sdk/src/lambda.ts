import { serve as edge } from "./edge.js";
import type { ServeHandlerOptions } from "./serve.js";

export const frameworkName = "aws-lambda";
export function serve(opts: ServeHandlerOptions) {
  const fetch = edge(opts);
  return async (event: any, _context?: unknown) => {
    const headers = new Headers(event.headers ?? undefined);
    const url = new URL(event.rawPath ?? event.path, "https://" + (headers.get("host") ?? event.requestContext?.domainName ?? "localhost"));
    url.search = event.rawQueryString ?? new URLSearchParams(event.queryStringParameters ?? {}).toString();
    const method = event.httpMethod ?? event.requestContext.http.method;
    const body = method === "GET" || method === "HEAD" || event.body == null
      ? undefined
      : event.isBase64Encoded ? Uint8Array.from(atob(event.body), c => c.charCodeAt(0)) : event.body;
    const res = await fetch(new Request(url, { method, headers, body }));
    return { statusCode: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  };
}
