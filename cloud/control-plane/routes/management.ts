import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { sealEventKey } from "../../route";
import { audit } from "../audit";
import { region, replica, seal } from "../plans";
import { tenantProxy } from "../proxy";
import { isId } from "../service";
import {
  checkoutSchema,
  issueKeySchema,
  provisionSchema,
  revokeKeySchema,
} from "../validators";
import {
  assertThat,
  extractBearer,
  jsonGuard,
  orgAuthGuard,
  type AppEnv,
  type ControlPlaneDeps,
} from "./context";

const zodErrorHook = (result: { success: boolean; error?: unknown }, c: any) => {
  if (!result.success) {
    return c.json({ error: "Invalid request payload" }, 400);
  }
};

export function createManagementRoutes(deps: ControlPlaneDeps) {
  const app = new Hono<AppEnv>();
  const authOrg = orgAuthGuard(deps);

  // Legacy /auth/* compatibility endpoints
  app.post("/auth/*", jsonGuard, (c) =>
    deps.auth.handle(c.req.path, c.get("body"), c.get("token"), c.env?.ip),
  );

  // Teams, scoped keys, audit, and MCP tenant listing
  for (const route of [
    "/team/*",
    "/keys/*",
    "/audit",
    "/audit.csv",
    "/mcp/tenants",
  ]) {
    app.post(route, jsonGuard, (c) => {
      assertThat(deps.dev || c.get("token").length >= 32, 401);
      return deps.teams.handle(
        c.req.path,
        c.get("body"),
        c.get("token"),
        c.env?.ip,
      );
    });
  }

  // Tenant console proxy
  app.post("/tenant/*", jsonGuard, (c) => {
    assertThat(deps.dev || c.get("token").length >= 32, 401);
    assertThat(!deps.dev, 425);
    return tenantProxy(
      deps.service,
      deps.teams,
      c.get("token"),
      c.req.path,
      c.get("body"),
      c.env?.ip,
    );
  });

  // Prometheus & OTLP metrics
  for (const route of ["/metrics", "/otlp"]) {
    app.get(route, async (c) => {
      const token = extractBearer(c);
      assertThat(deps.dev || token.length >= 32, 401);
      const id = c.req.query("id");
      const org = c.req.query("org") ?? undefined;
      assertThat(id && isId(id), 400);
      const { org: owner } = await deps.teams.authorize(
        deps.db.query,
        c.req.path,
        token,
        org,
        c.env?.ip,
      );
      return deps.alerts.metrics(owner, id!, c.req.path === "/otlp");
    });
  }

  // Overview
  app.post("/overview", jsonGuard, authOrg, async (c) => {
    const owner = c.get("owner");
    const token = c.get("token");
    const [account] = await deps.db.query(
      "select balance,coalesce(tier,'prepaid') tier,cells,soft,hard,auto_topup from accounts left join plans on owner=id where id=$1",
      [owner],
    );
    assertThat(account, 403);
    return c.json({
      ...account,
      operations: token.startsWith("vs.") && (await deps.ops.hasSession(token)),
      regions: ["iad", "fra", "sin"].filter((k) =>
        Object.hasOwn(deps.service.hosts, k),
      ),
      dev: deps.dev,
      quorum: !!deps.quorum,
      tenants: await deps.db.query(
        `select t.id,t.name,t.credential_version,p.epoch,e.host,p.backup_at,p.engine_version,p.desired_version,p.upgrade_ok,
 coalesce(l.expires>clock_timestamp(),false) active from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch) left join leases l using(tenant,epoch) where t.owner=$1 order by t.name`,
        [owner],
      ),
      keys: await deps.db.query(
        "select k.id,k.tenant,k.revoked_at from api_keys k join tenants t on t.id=k.tenant where t.owner=$1 order by k.credential_version desc",
        [owner],
      ),
      ledger: await deps.db.query(
        "select cents,created_at,split_part(reference,':',1) kind from billing_ledger where owner=$1 order by created_at desc limit 20",
        [owner],
      ),
    });
  });

  // Zod-validated management endpoints
  app.post(
    "/provision",
    jsonGuard,
    authOrg,
    zValidator("json", provisionSchema, zodErrorHook),
    async (c) => {
      const input = c.req.valid("json");
      const owner = c.get("owner");
      const actor = c.get("actor");
      assertThat(Object.hasOwn(deps.service.hosts, region(input.region)), 400);
      if (
        !deps.dev &&
        (
          await deps.db.query(
            "select 1 from plans where owner=$1 and auto_topup and not exists(select 1 from tenants where owner=$1 and operation=$2)",
            [owner, input.operation],
          )
        ).length
      ) {
        await deps.plans.refill(
          (await deps.billing()).stripe,
          owner,
          input.operation,
        );
      }
      return c.json(
        await deps.service.provision(
          owner,
          input.name,
          input.operation,
          actor,
          input.region,
        ),
      );
    },
  );

  app.post(
    "/issue",
    jsonGuard,
    authOrg,
    zValidator("json", issueKeySchema, zodErrorHook),
    async (c) => {
      const input = c.req.valid("json");
      return c.json(
        await deps.service.changeKey(
          c.get("owner"),
          input.id,
          undefined,
          undefined,
          c.get("actor"),
        ),
      );
    },
  );

  app.post(
    "/revoke",
    jsonGuard,
    authOrg,
    zValidator("json", revokeKeySchema, zodErrorHook),
    async (c) => {
      const input = c.req.valid("json");
      return c.json(
        await deps.service.changeKey(
          c.get("owner"),
          input.id,
          input.keyId,
          (version) => deps.invalidate(input.id, version),
          c.get("actor"),
        ),
      );
    },
  );

  app.post(
    "/checkout",
    jsonGuard,
    authOrg,
    zValidator("json", checkoutSchema, zodErrorHook),
    async (c) => {
      const input = c.req.valid("json");
      const owner = c.get("owner");
      if (!deps.dev)
        return c.json(
          await (await deps.billing()).create(
            owner,
            input.cents,
            input.operation,
          ),
        );
      await deps.service.credit(owner, input.cents, "demo:" + input.operation);
      return c.json({});
    },
  );

  // Plans, subscriptions, billing portal
  app.post("/plans", jsonGuard, authOrg, async (c) => {
    const owner = c.get("owner");
    const b = c.get("body");
    await audit(deps.db.query, owner, c.get("actor"), "plans.request", owner);
    return c.json(await deps.plans.configure(owner, b));
  });

  app.post("/subscribe", jsonGuard, authOrg, async (c) => {
    const owner = c.get("owner");
    const b = c.get("body");
    await audit(
      deps.db.query,
      owner,
      c.get("actor"),
      "subscribe.request",
      owner,
    );
    assertThat(!deps.dev, 503);
    const { stripe } = await deps.billing();
    return c.json(await deps.plans.subscribe(stripe, owner, b));
  });

  app.post("/portal", jsonGuard, authOrg, async (c) => {
    const owner = c.get("owner");
    await audit(deps.db.query, owner, c.get("actor"), "portal.request", owner);
    assertThat(!deps.dev, 503);
    const { stripe } = await deps.billing();
    return c.json(await deps.plans.portal(stripe, owner));
  });

  // Alerts, replicas, environments, sources, ingest
  app.post("/alerts", jsonGuard, authOrg, async (c) => {
    const b = c.get("body");
    assertThat(isId(b.id), 400);
    await audit(
      deps.db.query,
      c.get("owner"),
      c.get("actor"),
      "alerts.request",
      b.id,
    );
    return c.json(await deps.alerts.rule(c.get("owner"), b));
  });

  app.post("/replica", jsonGuard, authOrg, async (c) => {
    const owner = c.get("owner");
    const b = c.get("body");
    assertThat(isId(b.id), 400);
    await audit(deps.db.query, owner, c.get("actor"), "replica.request", b.id);
    assertThat(
      (
        await deps.db.query("select 1 from tenants where id=$1 and owner=$2", [
          b.id,
          owner,
        ])
      ).length,
      404,
    );
    if (b.remove === true)
      await deps.db.query("delete from replicas where tenant=$1", [b.id]);
    else
      await deps.db.query(
        "insert into replicas values($1,$2) on conflict(tenant) do update set ciphertext=$2",
        [b.id, seal(deps.service.derive("replicas"), b.id, replica(b))],
      );
    return c.json({});
  });

  app.post("/environments", jsonGuard, authOrg, async (c) => {
    const b = c.get("body");
    assertThat(isId(b.id), 400);
    return c.json(
      await deps.environments.manage(c.get("owner"), b, c.get("actor")),
    );
  });

  app.post("/sources", jsonGuard, authOrg, async (c) => {
    const b = c.get("body");
    assertThat(isId(b.id), 400);
    return c.json(
      await deps.sources.manage(c.get("owner"), b, c.get("actor")),
    );
  });

  app.post("/ingest", jsonGuard, authOrg, async (c) => {
    const b = c.get("body");
    const owner = c.get("owner");
    assertThat(isId(b.id), 400);
    assertThat(!deps.dev && Array.isArray(b.events) && b.events.length > 0, 400);
    const [key] = await deps.db.query(
      "select k.id from api_keys k join tenants t on t.id=k.tenant where t.owner=$1 and t.id=$2 and k.revoked_at is null order by k.credential_version desc limit 1",
      [owner, b.id],
    );
    assertThat(key, 404);
    const eventKey = await sealEventKey(
      b.id + "." + deps.service.derive("api:" + key.id),
      deps.service.signer,
    );
    const result = await fetch("https://api.vein.run/e/" + eventKey, {
      method: "POST",
      body: JSON.stringify(b.events),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    return new Response(result.body, {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  });

  // Signing key, inspect, replay, sync
  for (const route of ["/signing-key", "/inspect", "/replay", "/sync"]) {
    app.post(route, jsonGuard, authOrg, async (c) => {
      const b = c.get("body");
      const owner = c.get("owner");
      const actor = c.get("actor");
      assertThat(isId(b.id), 400);
      const [cell] = await deps.db.query(
        "select p.epoch,e.host from tenants t join cell_placement p on p.tenant=t.id join epochs e using(tenant,epoch) where t.id=$1 and t.owner=$2",
        [b.id, owner],
      );
      assertThat(cell, 404);
      if (route === "/signing-key") {
        await audit(deps.db.query, owner, actor, "signing_key", b.id);
        return c.json({
          signingKey: deps.service.derive("signing:" + b.id),
        });
      }
      if (route === "/inspect" || route === "/replay") {
        assertThat(
          !deps.dev && typeof b.run === "string" && /^[\w-]{1,128}$/.test(b.run),
          400,
        );
        const result = await fetch(
          deps.service.hosts[cell.host] + route + "/" + b.id,
          {
            method: "POST",
            headers: {
              authorization:
                "Bearer " +
                deps.service.derive("admin:" + cell.epoch + ":" + b.id),
              "X-Vein-Cell-Epoch": String(cell.epoch),
            },
            body: JSON.stringify({ run: b.run }),
            redirect: "error",
            signal: AbortSignal.timeout(6000),
          },
        );
        assertThat(result.ok, result.status as any);
        return c.json(await result.json());
      }
      assertThat(
        !deps.dev &&
          typeof b.url === "string" &&
          b.url.startsWith("https://") &&
          b.url.length <= 2048,
        400,
      );
      const hostOrigin = deps.service.hosts[cell.host];
      assertThat(new URL(hostOrigin).protocol === "https:", 503);
      const r = await fetch(hostOrigin + "/sync/" + b.id, {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + deps.service.derive("admin:" + cell.epoch + ":" + b.id),
          "X-Vein-Cell-Epoch": String(cell.epoch),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: b.url }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      assertThat(r.ok, r.status as any);
      await audit(deps.db.query, owner, actor, "sync", b.id);
      return c.json({ synced: true });
    });
  }

  return app;
}
