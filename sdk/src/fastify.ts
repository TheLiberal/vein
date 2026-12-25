import { serve as express } from "./express.js";
import type { ServeHandlerOptions } from "./serve.js";

export const frameworkName = "fastify";
export function serve(opts: ServeHandlerOptions) {
  const handle = express(opts);
  return async (req: any, reply: any) => {
    await handle(req, {
      status: reply.code.bind(reply),
      setHeader: reply.header.bind(reply),
      send: reply.send.bind(reply),
    });
    return reply;
  };
}

export function fastifyPlugin(
  app: any,
  { client, functions, options }: Pick<ServeHandlerOptions, "client" | "functions"> & {
    options?: Omit<ServeHandlerOptions, "client" | "functions">;
  },
  done: (error?: Error) => void
) {
  app.route({
    method: ["GET", "POST", "PUT"],
    url: options?.servePath ?? "/api/inngest",
    handler: serve({ client, functions, ...options }),
  });
  done();
}
export default fastifyPlugin;
