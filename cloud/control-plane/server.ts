import { local, catalog } from "./db";
import { Service, isId, requireThat, uuid } from "./service";
import { Billing } from "./billing";
import { digest } from "../route";
const dev = process.argv.includes("--local");
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw Error("Missing " + k);
  return v;
};
const db = dev ? await local() : catalog(env("DATABASE_URL"));
const service = new Service(
  db,
  dev ? uuid() : env("ROOT_SECRET"),
  dev ? uuid() : env("ROUTE_SECRET"),
  dev ? { iad: "https://example.invalid" } : JSON.parse(env("HOSTS")),
  dev ? 254 : Number(env("POOL_SLOTS")),
  dev,
);
requireThat(
  Number.isInteger(service.slots) && service.slots >= 1 && service.slots <= 254,
  500,
);
if (!dev)
  setInterval(
    () =>
      service
        .releaseExpired()
        .catch(() => console.error("Reservation reconciliation failed")),
    60000,
  );
const orgs = new Map<string, string>(
  dev ? [] : Object.entries(JSON.parse(env("ORG_DIGESTS"))),
);
const machines = new Map<string, string>(
  dev ? [] : Object.entries(JSON.parse(env("HOST_DIGESTS"))),
);
const edge = dev ? uuid() : env("EDGE_TOKEN");
const mirrorToken = dev ? uuid() : env("MIRROR_TOKEN");
const retirementToken = dev ? uuid() : env("RETIREMENT_TOKEN");
const operator = dev ? uuid() : env("OPERATOR_TOKEN");
requireThat(
  [edge, operator, mirrorToken, retirementToken].every((t) => t.length >= 32) &&
    new Set([
      edge,
      operator,
      mirrorToken,
      retirementToken,
      service.root,
      service.signer,
    ]).size === 6,
  500,
);
// A Stripe outage must never prevent an authority restart.
let connection: Promise<Billing> | undefined;
function billing() {
  return (connection ??= Billing.connect(
    service,
    env("STRIPE_SECRET_KEY"),
    env("STRIPE_WEBHOOK_SECRET"),
  ).catch(() => {
    connection = undefined;
    throw new Response(null, { status: 503 });
  }));
}
if (dev) await db.query("insert into accounts values('studio',5800)");
const json = Response.json;
async function api(req: Request) {
  const path = new URL(req.url).pathname;
  if (
    dev &&
    req.method === "GET" &&
    ["/", "/style.css", "/app.js", "/favicon.svg"].includes(path)
  )
    return new Response(
      Bun.file(
        import.meta.dir +
          "/../console/public" +
          (path === "/" ? "/index.html" : path),
      ),
    );
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  requireThat(req.method === "POST", 405);
  if (path === "/stripe" && !dev) {
    await (
      await billing()
    ).fulfill(await req.text(), req.headers.get("stripe-signature") ?? "");
    return json({});
  }
  requireThat(req.headers.get("content-type") === "application/json", 415);
  const bearer = req.headers.get("authorization") ?? "";
  const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
  if (!dev && token.length < 32) throw new Response(null, { status: 401 });
  const hash = await digest(token);
  const b = (await req.json()) as any;
  requireThat(b && typeof b === "object", 400);
  if (!["/overview", "/checkout", "/provision", "/assignments"].includes(path))
    requireThat(isId(b.id), 400);
  if (path === "/route" && hash === (await digest(edge)))
    return json({ token: await service.snapshot(b.id) });
  if (path === "/retired" && hash === (await digest(retirementToken))) {
    await service.retire(b.id, b.epoch, b.host);
    return json({});
  }
  if (path === "/promote" && hash === (await digest(operator)))
    return json({
      epoch: await service.promote(b.id, b.epoch, b.host, b.version),
    });
  if (
    !dev &&
    path === "/backup" &&
    hash === (await digest(mirrorToken)) &&
    token.length >= 32
  ) {
    requireThat(
      (
        await db.query(
          "update cell_placement set backup_at=clock_timestamp() where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch],
        )
      ).length,
    );
    return json({});
  }
  const host = machines.get(hash);
  if (host && path === "/recovery") {
    requireThat(
      (
        await db.query(
          "select 1 from recovery r join epochs e using(tenant,epoch) join cell_placement p using(tenant,epoch) where r.tenant=$1 and r.epoch=$2 and r.destination=$3 and e.host=$3",
          [b.id, b.epoch, host],
        )
      ).length,
    );
    return json({});
  }
  if (host && path === "/staged") {
    await service.staged(b.id, b.epoch, host, b.lineage, b.sha);
    return json({});
  }
  if (host && path === "/assignments")
    return json(
      await db.query(
        "select p.tenant,p.epoch,r.staged_digest from cell_placement p join epochs e using(tenant,epoch) left join recovery r on r.tenant=p.tenant and r.epoch=p.epoch-1 where e.host=$1 and not exists(select 1 from recovery old where old.tenant=p.tenant and old.epoch=p.epoch)",
        [host],
      ),
    );
  if (host && path === "/bootstrap") {
    const result = await db.query(
      `insert into bootstraps select l.tenant from leases l join epochs e using(tenant,epoch) where l.tenant=$1 and l.session=$2 and l.epoch=1 and l.expires>clock_timestamp() and e.host=$3 on conflict do nothing returning tenant`,
      [b.id, b.session, host],
    );
    requireThat(result.length);
    return json({});
  }
  if (host && path === "/heartbeat")
    return json(
      await service.heartbeat(b.id, host, b.epoch, b.session, b.ready === true),
    );
  const owner = dev ? "studio" : orgs.get(hash);
  requireThat(owner, 401);
  switch (path) {
    case "/overview": {
      const [account] = await db.query(
        "select balance from accounts where id=$1",
        [owner],
      );
      requireThat(account, 403);
      return json({
        ...account,
        dev,
        tenants: await db.query(
          `select t.id,t.name,t.credential_version,p.epoch,e.host,p.backup_at,
 coalesce(l.expires>clock_timestamp(),false) active from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch) left join leases l using(tenant,epoch) where t.owner=$1 order by t.name`,
          [owner],
        ),
        keys: await db.query(
          "select k.id,k.tenant,k.revoked_at from api_keys k join tenants t on t.id=k.tenant where t.owner=$1 order by k.credential_version desc",
          [owner],
        ),
        ledger: await db.query(
          "select cents,created_at,split_part(reference,':',1) kind from billing_ledger where owner=$1 order by created_at desc limit 20",
          [owner],
        ),
      });
    }
    case "/provision":
      return json(await service.provision(owner, b.name, b.operation));
    case "/signing-key":
    case "/sync": {
      requireThat(isId(b.id), 400);
      const [cell] = await db.query(
        "select e.host,p.epoch from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch) where t.owner=$1 and t.id=$2",
        [owner, b.id],
      );
      requireThat(cell, 404);
      await db.query(
        "insert into audit_log(owner,action,subject) values($1,$2,$3)",
        [owner, path, b.id],
      );
      if (path === "/signing-key")
        return json({ signingKey: service.derive("signing:" + b.id) });
      requireThat(
        !dev &&
          typeof b.url === "string" &&
          b.url.startsWith("https://") &&
          b.url.length <= 2048,
        400,
      );
      const origin = service.hosts[cell.host];
      requireThat(new URL(origin).protocol === "https:", 503);
      const r = await fetch(origin + "/sync/" + b.id, {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + service.derive("admin:" + cell.epoch + ":" + b.id),
          "X-Vein-Cell-Epoch": String(cell.epoch),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: b.url }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      requireThat(r.ok, r.status);
      return json({ synced: true });
    }
    case "/issue":
      return json(await service.changeKey(owner, b.id));
    case "/revoke": {
      requireThat(isId(b.keyId), 400);
      const result = await service.changeKey(
        owner,
        b.id,
        b.keyId,
        async (version) => {
          if (!dev) {
            const res = await fetch("https://api.vein.run/invalidate", {
              method: "POST",
              headers: { authorization: "Bearer " + edge },
              body: JSON.stringify({ tenant: b.id, version }),
              signal: AbortSignal.timeout(3000),
              redirect: "error",
            });
            requireThat(res.ok, 503);
          }
        },
      );
      return json(result);
    }
    case "/checkout":
      requireThat(
        [2900, 5800, 14500].includes(b.cents) && isId(b.operation),
        400,
      );
      if (!dev)
        return json(
          await (await billing()).create(owner, b.cents, b.operation),
        );
      await service.credit(owner, b.cents, "demo:" + b.operation);
      return json({});
    default:
      throw new Response(null, { status: 404 });
  }
}
Bun.serve({
  hostname: dev ? "127.0.0.1" : "0.0.0.0",
  port: dev ? 4317 : 8080,
  maxRequestBodySize: 262144,
  async fetch(req) {
    const origin = dev ? "http://127.0.0.1:4317" : "https://app.vein.run";
    if (
      (dev && req.headers.get("host") !== "127.0.0.1:4317") ||
      (req.headers.has("origin") && req.headers.get("origin") !== origin)
    )
      return new Response(null, { status: 403 });
    const res = await api(req).catch((e) =>
      e instanceof Response
        ? e
        : new Response(null, { status: e.code === "23505" ? 409 : 500 }),
    );
    for (const [k, v] of Object.entries({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "POST",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    }))
      res.headers.set(k, v);
    return res;
  },
});
console.log(
  dev
    ? "Local console http://127.0.0.1:4317"
    : "Control plane listening on 8080",
);
