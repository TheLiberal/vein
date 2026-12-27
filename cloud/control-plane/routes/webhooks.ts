import { Hono } from "hono";
import { assertThat, type AppEnv, type ControlPlaneDeps } from "./context";

export function createWebhookRoutes(deps: ControlPlaneDeps) {
  const app = new Hono<AppEnv>();

  app.post("/wh/:id", async (c) => {
    assertThat(!deps.dev, 404);
    await deps.sources.receive(c.req.param("id"), c.req.raw);
    return c.json({}, 202);
  });

  app.post("/deploy/:id", async (c) => {
    assertThat(!deps.dev, 404);
    await deps.environments.deploy(c.req.param("id"), c.req.raw);
    return c.json({}, 202);
  });

  app.post("/stripe", async (c) => {
    assertThat(!deps.dev, 404);
    await (
      await deps.billing()
    ).fulfill(await c.req.text(), c.req.header("stripe-signature") ?? "");
    return c.json({});
  });

  return app;
}
