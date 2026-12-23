import { createServeHandler, type ServeHandlerOptions } from "./serve.js";

/**
 * Drop-in Next.js App Router adapter (`import { serve } from 'inngest/next'`).
 * Returns `{ GET, POST, PUT }` route handlers.
 */
export function serve(opts: ServeHandlerOptions) {
  const handlers = createServeHandler(opts);
  return {
    GET: (req: Request, _ctx?: any) => handlers.GET(req),
    POST: (req: Request, _ctx?: any) => handlers.POST(req),
    PUT: (req: Request, _ctx?: any) => handlers.PUT(req),
  };
}
