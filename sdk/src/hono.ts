import { createServeHandler, type ServeHandlerOptions } from "./serve.js";

/**
 * Drop-in Hono adapter (`import { serve } from 'inngest/hono'`).
 */
export function serve(opts: ServeHandlerOptions) {
  const handlers = createServeHandler(opts);
  return (c: { req: { raw: Request } }) => handlers.fetch(c.req.raw);
}
