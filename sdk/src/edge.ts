import { createServeHandler, type ServeHandlerOptions } from "./serve.js";

/**
 * Drop-in Edge / Fetch API adapter (`import { serve } from 'inngest/edge'`).
 */
export function serve(opts: ServeHandlerOptions) {
  const handlers = createServeHandler(opts);
  return (req: Request) => handlers.fetch(req);
}
