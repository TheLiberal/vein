import { tenantProxy } from "./proxy";
import { Environments } from "./envs";
import { Sources } from "./webhooks";
import { Auth, config, cleanup } from "./auth";
import { Teams, clientIP } from "./teams";
import { audit } from "./audit";
import { sealEventKey } from "../route";
import { Quorum } from "./quorum";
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
const urls: string[] = dev ? [] : JSON.parse(env("LEASE_DATABASE_URLS"));
if (
  !dev &&
  (urls.length !== 3 ||
    new Set([...urls, env("DATABASE_URL")].map((u) => new URL(u).hostname))
      .size !== 4)
)
  throw Error("independent lease databases required");
const quorum = dev
  ? undefined
  : new Quorum(urls.map((url) => catalog(url, true)));
const service = new Service(
  db,
  dev ? uuid() : env("ROOT_SECRET"),
  dev ? uuid() : env("ROUTE_SECRET"),
  dev ? { iad: "https://example.invalid" } : JSON.parse(env("HOSTS")),
  dev ? 254 : Number(env("POOL_SLOTS")),
  dev,
  quorum,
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
  dev ? [] : Object.entries(JSON.parse(process.env.ORG_DIGESTS ?? "{}")),
);
if (dev) orgs.set(await digest(""), "studio");
const auth = new Auth(
  db,
  service.derive("cloud:sessions:v1"),
  dev ? { origin: "http://127.0.0.1:4317" } : config(process.env),
);
const teams = new Teams(auth, orgs);
const ingress = dev
  ? undefined
  : process.env.FLY_APP_NAME
    ? env("TRUSTED_PROXY_CIDRS")
    : process.env.TRUSTED_PROXY_CIDRS;
if (!dev)
  setInterval(
    () => cleanup(db.query).catch(() => console.error("Auth cleanup failed")),
    60000,
  );
const machines = new Map<string, string>(
  dev ? [] : Object.entries(JSON.parse(env("HOST_DIGESTS"))),
);
const edge = dev ? uuid() : env("EDGE_TOKEN");
const mirrorToken = dev ? uuid() : env("MIRROR_TOKEN");
const watermarkToken = dev ? uuid() : env("WATERMARK_TOKEN");
const retirementToken = dev ? uuid() : env("RETIREMENT_TOKEN");
const operator = dev ? uuid() : env("OPERATOR_TOKEN");
requireThat(
  [edge, operator, mirrorToken, retirementToken, watermarkToken].every(
    (t) => t.length >= 32,
  ) &&
    new Set([
      edge,
      operator,
      mirrorToken,
      retirementToken,
      watermarkToken,
      service.root,
      service.signer,
    ]).size === 7,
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
async function invalidate(tenant: string, version: number) {
  if (dev) return;
  const res = await fetch("https://api.vein.run/invalidate", {
    method: "POST",
    headers: { authorization: "Bearer " + edge },
    body: JSON.stringify({ tenant, version }),
    signal: AbortSignal.timeout(3000),
    redirect: "error",
  });
  requireThat(res.ok, 503);
}
const environments = new Environments(service, fetch, invalidate);
const sources = new Sources(environments);
if (!dev)
  setInterval(
    () =>
      environments
        .tick()
        .catch(() => console.error("Environment reconciliation failed")),
    15000,
  );
const projecting = new Set<string>();
const json = Response.json;
async function api(req: Request, ip?: string) {
  const path = new URL(req.url).pathname;
  if (
    dev &&
    req.method === "GET" &&
    [
      "/",
      "/style.css",
      "/app.js",
      "/login.js",
      "/inspect.js",
      "/payload.js",
      "/favicon.svg",
    ].includes(path)
  )
    return new Response(
      Bun.file(
        import.meta.dir +
          "/../console/public" +
          (path === "/" ? "/index.html" : path),
      ),
    );
  if (req.method === "GET" && path === "/healthz") return json({});
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  requireThat(req.method === "POST", 405);
  if (!dev && path.startsWith("/wh/")) {
    await sources.receive(path.slice(4), req);
    return json({}, { status: 202 });
  }
  if (!dev && path.startsWith("/deploy/")) {
    await environments.deploy(path.slice(8), req);
    return json({}, { status: 202 });
  }
  if (path === "/stripe" && !dev) {
    await (
      await billing()
    ).fulfill(await req.text(), req.headers.get("stripe-signature") ?? "");
    return json({});
  }
  requireThat(req.headers.get("content-type") === "application/json", 415);
  const bearer = req.headers.get("authorization") ?? "";
  const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";

  const hash = await digest(token);
  const b = (await req.json().catch(() => null)) as any;
  requireThat(b && typeof b === "object", 400);
  if (path.startsWith("/auth/")) return auth.handle(path, b, token, ip);
  requireThat(dev || token.length >= 32, 401);
  if (
    path.startsWith("/team/") ||
    path.startsWith("/keys/") ||
    ["/audit", "/audit.csv", "/mcp/tenants"].includes(path)
  )
    return teams.handle(path, b, token, ip);
  if (path.startsWith("/tenant/")) {
    requireThat(!dev, 425);
    return tenantProxy(service, teams, token, path, b, ip);
  }
  if (!["/overview", "/checkout", "/provision", "/assignments"].includes(path))
    requireThat(isId(b.id), 400);
  if (path === "/route" && hash === (await digest(edge)))
    return json({ token: await service.snapshot(b.id) });
  if (
    quorum &&
    path === "/grant-check" &&
    hash === (await digest(retirementToken))
  ) {
    requireThat(!environments.draining.has(b.id), 409);
    await quorum.verify(b.id, b.epoch, b.host, b.session);
    return json({});
  }
  if (quorum && path === "/renew" && machines.has(hash)) {
    requireThat(!environments.draining.has(b.id), 409);
    await quorum.renew(b.id, b.epoch, machines.get(hash)!, b.session);
    if (!projecting.has(b.id)) {
      projecting.add(b.id);
      void db
        .query(
          "update leases set pending_digest=null,expires=clock_timestamp()+interval '15 seconds' where tenant=$1 and epoch=$2 and session=$3",
          [b.id, b.epoch, b.session],
        )
        .catch(() => {})
        .finally(() => projecting.delete(b.id));
    }
    return json({ epoch: b.epoch });
  }
  if (path === "/attest" && hash === (await digest(watermarkToken))) {
    await service.attest(b.id, b.epoch, b.host, b.sha, b.txid, b.after);
    return json({});
  }
  if (path === "/verified" && hash === (await digest(watermarkToken))) {
    requireThat(typeof b.txid === "string" && /^[a-f0-9]{16}$/.test(b.txid));
    requireThat(
      (
        await db.query(
          "update cell_placement set verified_txid=greatest(verified_txid,$3) where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch, b.txid],
        )
      ).length,
    );
    return json({});
  }
  if (path === "/plan" && hash === (await digest(operator))) {
    const [row] = await db.query(
      "select p.epoch,e.host,t.credential_version version,t.reservation,l.ready,r.verified_digest sha,r.replay_after::float8 as after,r.restored_txid txid,coalesce(l.expires>clock_timestamp(),false) active from tenants t join cell_placement p on p.tenant=t.id join epochs e using(tenant,epoch) left join leases l using(tenant,epoch) left join recovery r on r.tenant=t.id and r.epoch=p.epoch-1 where t.id=$1",
      [b.id],
    );
    requireThat(
      row &&
        Object.hasOwn(service.hosts, b.host) &&
        row.reservation === "captured",
    );
    return json(row);
  }
  if (quorum && path === "/seal" && hash === (await digest(retirementToken))) {
    requireThat(Object.hasOwn(service.hosts, b.host));
    await db.transaction(async (q) => {
      const r = await service.locked(q, b.id);
      requireThat(r.epoch === b.epoch);
      await quorum.seal(b.id, b.epoch);
    });
    return json({});
  }
  if (path === "/retired" && hash === (await digest(retirementToken))) {
    await service.retire(b.id, b.epoch, b.host);
    return json({});
  }
  if (path === "/promote" && hash === (await digest(operator)))
    return json({
      epoch: await service.promote(
        b.id,
        b.epoch,
        b.host,
        b.version,
        b.sha,
        b.txid,
      ),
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
    return json(await environments.assignments(host));
  if (host && path === "/bootstrap") {
    await service.bootstrap(b.id, b.session, host);
    return json({});
  }
  if (host && path === "/heartbeat")
    return json(
      await service.heartbeat(
        b.id,
        host,
        b.epoch,
        b.session,
        b.ready === true,
        b.pending,
      ),
    );
  const { org: owner, actor } = await teams.authorize(
    db.query,
    path,
    token,
    b.org,
    ip,
  );
  switch (path) {
    case "/environments":
      return json(await environments.manage(owner, b, actor));
    case "/sources":
      return json(await sources.manage(owner, b, actor));
    case "/ingest": {
      requireThat(!dev && Array.isArray(b.events) && b.events.length > 0, 400);
      const [key] = await db.query(
        "select k.id from api_keys k join tenants t on t.id=k.tenant where t.owner=$1 and t.id=$2 and k.revoked_at is null order by k.credential_version desc limit 1",
        [owner, b.id],
      );
      requireThat(key, 404);
      const eventKey = await sealEventKey(
        b.id + "." + service.derive("api:" + key.id),
        service.signer,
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
    }
    case "/overview": {
      const [account] = await db.query(
        "select balance from accounts where id=$1",
        [owner],
      );
      requireThat(account, 403);
      return json({
        ...account,
        dev,
        quorum: !!quorum,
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
      return json(await service.provision(owner, b.name, b.operation, actor));
    case "/signing-key":
    case "/sync": {
      requireThat(isId(b.id), 400);
      const [cell] = await db.query(
        "select e.host,p.epoch from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch) where t.owner=$1 and t.id=$2",
        [owner, b.id],
      );
      requireThat(cell, 404);
      await audit(
        db.query,
        owner,
        actor,
        path === "/sync" ? "sync.request" : "signing-key",
        b.id,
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
      await audit(db.query, owner, actor, "sync", b.id);
      return json({ synced: true });
    }
    case "/issue":
      return json(
        await service.changeKey(owner, b.id, undefined, undefined, actor),
      );
    case "/revoke": {
      requireThat(isId(b.keyId), 400);
      const result = await service.changeKey(
        owner,
        b.id,
        b.keyId,
        (version) => invalidate(b.id, version),
        actor,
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
  async fetch(req, server) {
    const origin = dev ? "http://127.0.0.1:4317" : "https://app.vein.run";
    if (
      (dev && req.headers.get("host") !== "127.0.0.1:4317") ||
      (req.headers.has("origin") && req.headers.get("origin") !== origin)
    )
      return new Response(null, { status: 403 });
    const res = await api(
      req,
      clientIP(req, server.requestIP(req)?.address, ingress),
    ).catch((e) =>
      e instanceof Response
        ? e
        : new Response(null, { status: e.code === "23505" ? 409 : 500 }),
    );
    for (const [k, v] of Object.entries({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Expose-Headers": "X-Next-Cursor",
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
