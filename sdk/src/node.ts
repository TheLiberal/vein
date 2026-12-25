import { createServer as httpServer, type RequestListener } from "node:http";
import { serve as express } from "./express.js";
import type { ServeHandlerOptions } from "./serve.js";

export const frameworkName = "node";

export function serve(opts: ServeHandlerOptions): RequestListener {
  const handle = express(opts);
  return (req, res) => {
    handle(req, {
      status(code: number) { res.statusCode = code; },
      setHeader: res.setHeader.bind(res),
      send: res.end.bind(res),
    }).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  };
}

export function createServer(opts: ServeHandlerOptions) {
  return httpServer(serve(opts));
}
