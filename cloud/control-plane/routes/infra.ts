import { Hono } from "hono";
import { digest, signManagementGrant } from "../../route";
import { audit } from "../audit";
import { open, snapshotLimit } from "../plans";
import { isId } from "../service";
import {
  assertThat,
  jsonGuard,
  type AppEnv,
  type ControlPlaneDeps,
} from "./context";

export function createInfraRoutes(deps: ControlPlaneDeps) {
  const app = new Hono<AppEnv>();
  const projecting = new Set<string>();

  const requireTokenLen = (token: string) =>
    assertThat(deps.dev || token.length >= 32, 401);

  app.post("/route", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.edge)), 401);
    return c.json({ token: await deps.service.snapshot(b.id) });
  });

  app.post("/management/authorize", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.edge)), 401);
    assertThat(
      typeof b.token === "string" &&
        b.token.length >= 32 &&
        ["read", "write", "owner"].includes(b.scope),
      400,
    );
    const { org: owner, actor } = await deps.teams.authorize(
      deps.db.query,
      "/manage/" + b.scope,
      b.token,
      undefined,
      typeof b.ip === "string" ? b.ip : undefined,
      b.id,
    );
    const [row] = await deps.db.query(
      `select e.host, p.epoch, l.session, l.ready, t.operation, t.name,
        (select tier from plans where owner=t.owner) tier
       from tenants t
       join cell_placement p on p.tenant = t.id
       join epochs e using (tenant, epoch)
       join leases l using (tenant, epoch)
       where t.id = $1 and t.owner = $2 and t.reservation = 'captured'
         and l.expires > clock_timestamp()
         and not exists (
           select 1 from environments v
           where v.cell = t.id and (v.archived is not null or v.expires <= clock_timestamp())
         )
         and not exists (
           select 1 from recovery r
           where r.tenant = t.id and r.epoch = p.epoch
         )`,
      [b.id, owner],
    );
    assertThat(row, 404);
    assertThat(row.ready && row.session, 503);
    const limit = b.importing
      ? snapshotLimit(row.tier ?? "prepaid")
      : undefined;
    if (b.importing) {
      assertThat(b.scope === "owner" && isId(b.operation), 403);
      if (b.action === "prepare" || b.action === "import") {
        assertThat(
          isId(b.operation) && Number.isSafeInteger(b.bytes) && b.bytes > 0,
          400,
        );
        assertThat(b.bytes <= limit!, 413);
        if (b.action === "import" && !b.replace)
          assertThat(
            row.operation === b.operation &&
              row.name === "import-" + b.operation,
            403,
          );
      }
    }
    if (b.inventory !== undefined) {
      assertThat(
        b.scope === "read" && ["envs", "webhooks"].includes(b.inventory),
        400,
      );
      const data = await deps.db.query(
        b.inventory === "envs"
          ? "select cell,kind,branch,expires,deployed_at from environments where cell=$1"
          : "select id,provider,event_name from webhook_sources where cell=$1 order by id",
        [b.id],
      );
      return c.json({ data });
    }
    const hostOrigin = deps.service.hosts[row.host];
    assertThat(hostOrigin && new URL(hostOrigin).protocol === "https:", 503);
    if (deps.quorum)
      await deps.quorum.verify(b.id, row.epoch, row.host, row.session);
    if (b.importing && b.action === "prepare") {
      if (b.replace) return c.json({ tenant: b.id, limit });
      await deps.teams.authorize(
        deps.db.query,
        "/provision",
        b.token,
        owner,
        b.ip,
      );
      const tenant = await deps.service.reserveImport(
        owner,
        b.operation,
        actor,
        row.host,
      );
      return c.json({ tenant, limit });
    }
    if (
      b.scope === "owner" &&
      (!b.importing || b.action === "activate" || b.first)
    )
      await audit(
        deps.db.query,
        owner,
        b.importing ? "snapshot." + b.action + ".request" : "snapshot.export",
        b.id,
        actor,
      );
    const admin = deps.service.derive("admin:" + row.epoch + ":" + b.id);
    const grant = await signManagementGrant(
      {
        tenant: b.id,
        epoch: row.epoch,
        scope: b.scope,
        ...(b.importing && {
          importPolicy: {
            limit,
            action: b.action,
            operation: b.operation,
            replace: b.replace,
            bytes: b.bytes,
          },
        }),
        expires: Date.now() + 60000,
      },
      admin,
    );
    return c.json({ origin: hostOrigin, epoch: row.epoch, grant });
  });

  app.post("/grant-check", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(deps.quorum && isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.retirementToken)), 401);
    assertThat(!deps.environments.draining.has(b.id), 409);
    await deps.quorum.verify(b.id, b.epoch, b.host, b.session);
    return c.json({});
  });

  app.post("/renew", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(deps.quorum && isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    assertThat(!deps.environments.draining.has(b.id), 409);
    await deps.quorum.renew(b.id, b.epoch, host, b.session);
    if (!projecting.has(b.id)) {
      projecting.add(b.id);
      void deps.db
        .query(
          "update leases set pending_digest=null,expires=clock_timestamp()+interval '15 seconds' where tenant=$1 and epoch=$2 and session=$3",
          [b.id, b.epoch, b.session],
        )
        .catch(() => {})
        .finally(() => projecting.delete(b.id));
    }
    return c.json({ epoch: b.epoch });
  });

  app.post("/attest", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.watermarkToken)), 401);
    await deps.service.attest(b.id, b.epoch, b.host, b.sha, b.txid, b.after);
    return c.json({});
  });

  app.post("/verified", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.watermarkToken)), 401);
    assertThat(typeof b.txid === "string" && /^[a-f0-9]{16}$/.test(b.txid));
    assertThat(
      (
        await deps.db.query(
          "update cell_placement set verified_txid=greatest(verified_txid,$3) where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch, b.txid],
        )
      ).length,
    );
    return c.json({});
  });

  app.post("/plan", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.operator)), 401);
    const [row] = await deps.db.query(
      "select p.epoch,e.host,t.credential_version version,t.reservation,l.ready,r.verified_digest sha,r.replay_after::float8 as after,r.restored_txid txid,coalesce(l.expires>clock_timestamp(),false) active from tenants t join cell_placement p on p.tenant=t.id join epochs e using(tenant,epoch) left join leases l using(tenant,epoch) left join recovery r on r.tenant=t.id and r.epoch=p.epoch-1 where t.id=$1",
      [b.id],
    );
    assertThat(
      row &&
        Object.hasOwn(deps.service.hosts, b.host) &&
        row.reservation === "captured",
    );
    return c.json(row);
  });

  app.post("/seal", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(deps.quorum && isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.retirementToken)), 401);
    assertThat(Object.hasOwn(deps.service.hosts, b.host));
    await deps.db.transaction(async (q) => {
      const r = await deps.service.locked(q, b.id);
      assertThat(r.epoch === b.epoch);
      await deps.quorum!.seal(b.id, b.epoch);
    });
    return c.json({});
  });

  app.post("/retired", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.retirementToken)), 401);
    await deps.service.retire(b.id, b.epoch, b.host);
    return c.json({});
  });

  app.post("/promote", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.operator)), 401);
    return c.json({
      epoch: await deps.service.promote(
        b.id,
        b.epoch,
        b.host,
        b.version,
        b.sha,
        b.txid,
      ),
    });
  });

  app.post("/backup", jsonGuard, async (c) => {
    const b = c.get("body");
    assertThat(!deps.dev && c.get("token").length >= 32, 401);
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.mirrorToken)), 401);
    assertThat(
      (
        await deps.db.query(
          "update cell_placement set backup_at=clock_timestamp() where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch],
        )
      ).length,
    );
    return c.json({});
  });

  app.post("/recovery", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    assertThat(
      (
        await deps.db.query(
          "select 1 from recovery r join epochs e using(tenant,epoch) join cell_placement p using(tenant,epoch) where r.tenant=$1 and r.epoch=$2 and r.destination=$3 and e.host=$3",
          [b.id, b.epoch, host],
        )
      ).length,
    );
    return c.json({});
  });

  app.post("/staged", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    await deps.service.staged(b.id, b.epoch, host, b.lineage, b.sha);
    return c.json({});
  });

  app.post("/assignments", jsonGuard, async (c) => {
    requireTokenLen(c.get("token"));
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    return c.json(await deps.environments.assignments(host));
  });

  app.post("/bootstrap", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    await deps.service.bootstrap(b.id, b.session, host);
    return c.json({});
  });

  app.post("/heartbeat", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    return c.json(
      await deps.service.heartbeat(
        b.id,
        host,
        b.epoch,
        b.session,
        b.ready === true,
        b.pending,
      ),
    );
  });

  app.post("/usage", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    await deps.alerts.report(host, b);
    return c.json({});
  });

  app.post("/upgrade-status", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    const host = deps.machines.get(c.get("tokenHash"));
    assertThat(host, 401);
    await deps.db.query(
      "update cell_placement p set engine_version=$4, upgrade_ok=$5 from epochs e where p.tenant=$1 and p.epoch=$2 and p.desired_version=$3 and e.tenant=p.tenant and e.epoch=p.epoch and e.host=$6",
      [b.id, b.epoch, b.version, b.actual, b.ok, host],
    );
    return c.json({});
  });

  app.post("/upgrade", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(c.get("tokenHash") === (await digest(deps.operator)), 401);
    assertThat(
      typeof b.version === "string" && /^\d+\.\d+\.\d+$/.test(b.version),
      400,
    );
    assertThat(
      (
        await deps.db.query(
          "update cell_placement set desired_version=$3,upgrade_ok=null where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch, b.version],
        )
      ).length,
    );
    return c.json({});
  });

  app.post("/replica-target", jsonGuard, async (c) => {
    const b = c.get("body");
    requireTokenLen(c.get("token"));
    assertThat(isId(b.id), 400);
    assertThat(
      deps.exporters.get(c.get("tokenHash")) === b.id + ":" + b.epoch,
      401,
    );
    const [row] = await deps.db.query(
      "select ciphertext from replicas join cell_placement using(tenant) where tenant=$1 and epoch=$2",
      [b.id, b.epoch],
    );
    return c.json(
      row ? open(deps.service.derive("replicas"), b.id, row.ciphertext) : null,
    );
  });

  return app;
}
