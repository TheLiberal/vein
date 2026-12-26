import { createRequire } from "node:module";
import { options } from "./options.js";

const [framework, mode] = process.argv.slice(2);
const load = mode === "cjs" ? createRequire(import.meta.url) : (name) => import(name);
const { Inngest } = await load("@vein-dev/sdk");
const adapter = await load(`@vein-dev/sdk/${framework}`);
const config = options(Inngest);
const hostname = "127.0.0.1";
const port = Number(process.env.PORT);

switch (framework) {
  case "express": {
    const { default: express } = await import("express");
    const app = express();
    app.all("/api/vein", express.raw({ type: "application/json" }), adapter.serve(config));
    app.listen(port, hostname);
    break;
  }
  case "hono": {
    const { Hono } = await import("hono");
    const { serve } = await import("@hono/node-server");
    const app = new Hono();
    app.all("/api/vein", adapter.serve(config));
    serve({ fetch: app.fetch, hostname, port });
    break;
  }
  case "bun":
    Bun.serve({ hostname, port, fetch: adapter.serve(config) });
    break;
  case "connect": {
    const worker = await adapter.connect({ apps: [config] });
    process.once("SIGTERM", async () => {
      await worker.close();
      process.exit(0);
    });
    break;
  }
  default:
    throw new Error(framework);
}
