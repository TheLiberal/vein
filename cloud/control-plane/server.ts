import { Hono } from "hono";
import { Ops } from "./ops";
import { createCustomerAuth } from "./customer-auth";
import { createMailer } from "./mail";
import { createOpsAuth } from "./ops-auth";
import {
  checkoutSchema,
  issueKeySchema,
  parseJsonBody,
  provisionSchema,
  revokeKeySchema,
} from "./validators";
import { tenantProxy } from "./proxy";
import { snapshotLimit, Plans, replica, seal, open, region } from "./plans";
import { Alerts } from "./alerts";
import { Environments } from "./envs";
import { Sources } from "./webhooks";
import { Auth, config, cleanup } from "./auth";
import { Teams, clientIP } from "./teams";
import { audit } from "./audit";
import { sealEventKey, signManagementGrant } from "../route";
import { Quorum } from "./quorum";
import { local, localPostgres, seedDemo, catalog, createDrizzle } from "./db";
import { Service, isId, requireThat, uuid } from "./service";
import { Billing } from "./billing";
import { digest } from "../route";
const dev = process.argv.includes("--local");
const localPort = Number(process.env.LOCAL_PORT ?? 4317);
const localHost = "127.0.0.1:" + localPort;
const localOrigin = "http://" + localHost;
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw Error("Missing " + k);
  return v;
};
const db = dev
  ? process.env.LOCAL_DATABASE_URL
    ? await localPostgres(process.env.LOCAL_DATABASE_URL)
    : await local()
  : catalog(env("DATABASE_URL"));
const urls: string[] = dev ? [] : JSON.parse(env("LEASE_DATABASE_URLS"));
if (
  !dev &&
  (urls.length !== 3 ||
    new Set([...urls, env("DATABASE_URL")].map((u) => new URL(u).hostname))
      .size !== 4)
)
  throw Error("independent lease databases required");
const voters = urls.map((url) => catalog(url, true));
const quorum = dev ? undefined : new Quorum(voters);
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
  dev ? { origin: localOrigin } : config(process.env),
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
const exporters = new Map<string, string>(
  dev ? [] : Object.entries(JSON.parse(process.env.EXPORT_DIGESTS ?? "{}")),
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
if (dev) await seedDemo(db);
const plans = new Plans(db),
  alerts = new Alerts(service);
if (!dev)
  setInterval(
    () => alerts.flush().catch(() => console.error("Alert sweep failed")),
    15000,
  );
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
// Do not elevate an existing organization, machine or service credential
// if it is accidentally copied into the dashboard configuration.
const admin = process.env.OPS_ADMIN_TOKEN;
const adminDigest = admin && (await digest(admin));
const dedicated =
  adminDigest &&
  ![machines, orgs, exporters].some((m) => m.has(adminDigest)) &&
  ![
    edge,
    operator,
    mirrorToken,
    retirementToken,
    watermarkToken,
    service.root,
    service.signer,
  ].includes(admin!);
const pgUrl = dev ? process.env.LOCAL_DATABASE_URL : env("DATABASE_URL");
const drizzleDb = pgUrl ? createDrizzle(pgUrl, dev) : undefined;
const mailer = createMailer({
  resendApiKey: process.env.RESEND_API_KEY,
  from: process.env.RESEND_FROM,
  webhookUrl: process.env.AUTH_MAIL_URL,
  webhookToken: process.env.AUTH_MAIL_TOKEN,
  dev,
});
const authBaseURL = dev
  ? localOrigin
  : (process.env.OPS_AUTH_URL ?? "https://vein-cloud-control.fly.dev");
const authOrigin = dev ? localOrigin : "https://app.vein.run";

const opsAuth = drizzleDb
  ? createOpsAuth({
      orm: drizzleDb.orm,
      secret: service.derive("cloud:ops:better-auth:v1"),
      baseURL: authBaseURL,
      origin: authOrigin,
      dev,
      allowlistEmails: process.env.OPS_ADMIN_EMAILS,
    })
  : undefined;
if (dev && opsAuth) await opsAuth.seedLocalOperator();

const customerAuth = drizzleDb
  ? createCustomerAuth({
      orm: drizzleDb.orm,
      mailer,
      secret: service.derive("cloud:customer:better-auth:v1"),
      baseURL: authBaseURL,
      origin: authOrigin,
      dev,
      github:
        process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
          ? {
              clientId: process.env.GITHUB_CLIENT_ID,
              clientSecret: process.env.GITHUB_CLIENT_SECRET,
            }
          : undefined,
      google:
        process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
          ? {
              clientId: process.env.GOOGLE_CLIENT_ID,
              clientSecret: process.env.GOOGLE_CLIENT_SECRET,
            }
          : undefined,
    })
  : undefined;

const ops = new Ops({
  db,
  voters,
  hosts: service.hosts,
  machines,
  auth,
  opsAuth,
  token: dedicated ? admin : undefined,
  emails: process.env.OPS_ADMIN_EMAILS,
});
const projecting = new Set<string>();
const json = Response.json;
async function api(req: Request, ip?: string) {
  const path = new URL(req.url).pathname;
  if (
    dev &&
    req.method === "GET" &&
    !path.startsWith("/ops/") &&
    !["/healthz", "/metrics", "/otlp"].includes(path) &&
    !path.includes("..")
  ) {
    const dist = import.meta.dir + "/../console/dist";
    const file = Bun.file(dist + (path === "/" ? "/index.html" : path));
    if (await file.exists()) return new Response(file);
    const fallback = Bun.file(dist + "/index.html");
    if (await fallback.exists()) return new Response(fallback);
  }
  if (req.method === "GET" && path === "/healthz") return json({});
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/ops" || path.startsWith("/ops/")) return ops.handle(req);
  const metrics = req.method === "GET" && ["/metrics", "/otlp"].includes(path);
  requireThat(metrics || req.method === "POST", 405);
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
  if (!metrics)
    requireThat(req.headers.get("content-type") === "application/json", 415);
  const bearer = req.headers.get("authorization") ?? "";
  const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";

  const hash = await digest(token);
  const params = new URL(req.url).searchParams;
  const b = metrics
    ? { id: params.get("id"), org: params.get("org") ?? undefined }
    : ((await req.json().catch(() => null)) as any);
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
  if (
    ![
      "/overview",
      "/checkout",
      "/provision",
      "/assignments",
      "/plans",
      "/subscribe",
      "/portal",
    ].includes(path)
  )
    requireThat(isId(b.id), 400);
  if (path === "/route" && hash === (await digest(edge)))
    return json({ token: await service.snapshot(b.id) });
  if (path === "/management/authorize" && hash === (await digest(edge))) {
    requireThat(
      typeof b.token === "string" &&
        b.token.length >= 32 &&
        ["read", "write", "owner"].includes(b.scope),
      400,
    );
    const { org: owner, actor } = await teams.authorize(
      db.query,
      "/manage/" + b.scope,
      b.token,
      undefined,
      typeof b.ip === "string" ? b.ip : undefined,
      b.id,
    );
    const [row] = await db.query(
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
    requireThat(row, 404);
    requireThat(row.ready && row.session, 503);
    const limit = b.importing
      ? snapshotLimit(row.tier ?? "prepaid")
      : undefined;
    if (b.importing) {
      requireThat(b.scope === "owner" && isId(b.operation), 403);
      if (b.action === "prepare" || b.action === "import") {
        requireThat(
          isId(b.operation) && Number.isSafeInteger(b.bytes) && b.bytes > 0,
          400,
        );
        requireThat(b.bytes <= limit!, 413);
        if (b.action === "import" && !b.replace)
          requireThat(
            row.operation === b.operation &&
              row.name === "import-" + b.operation,
            403,
          );
      }
    }
    if (b.inventory !== undefined) {
      requireThat(
        b.scope === "read" && ["envs", "webhooks"].includes(b.inventory),
        400,
      );
      const data = await db.query(
        b.inventory === "envs"
          ? "select cell,kind,branch,expires,deployed_at from environments where cell=$1"
          : "select id,provider,event_name from webhook_sources where cell=$1 order by id",
        [b.id],
      );
      return json({ data });
    }
    const hostOrigin = service.hosts[row.host];
    requireThat(hostOrigin && new URL(hostOrigin).protocol === "https:", 503);
    if (quorum) await quorum.verify(b.id, row.epoch, row.host, row.session);
    if (b.importing && b.action === "prepare") {
      if (b.replace) return json({ tenant: b.id, limit });
      await teams.authorize(db.query, "/provision", b.token, owner, b.ip);
      const tenant = await service.reserveImport(
        owner,
        b.operation,
        actor,
        row.host,
      );
      return json({ tenant, limit });
    }
    if (
      b.scope === "owner" &&
      (!b.importing || b.action === "activate" || b.first)
    )
      await audit(
        db.query,
        owner,
        b.importing ? "snapshot." + b.action + ".request" : "snapshot.export",
        b.id,
        actor,
      );
    const admin = service.derive("admin:" + row.epoch + ":" + b.id);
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
    return json({ origin: hostOrigin, epoch: row.epoch, grant });
  }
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
  if (host && path === "/usage") {
    await alerts.report(host, b);
    return json({});
  }
  if (host && path === "/upgrade-status") {
    await db.query(
      "update cell_placement p set engine_version=$4, upgrade_ok=$5 from epochs e where p.tenant=$1 and p.epoch=$2 and p.desired_version=$3 and e.tenant=p.tenant and e.epoch=p.epoch and e.host=$6",
      [b.id, b.epoch, b.version, b.actual, b.ok, host],
    );
    return json({});
  }
  if (path === "/upgrade" && hash === (await digest(operator))) {
    requireThat(
      typeof b.version === "string" && /^\d+\.\d+\.\d+$/.test(b.version),
      400,
    );
    requireThat(
      (
        await db.query(
          "update cell_placement set desired_version=$3,upgrade_ok=null where tenant=$1 and epoch=$2 returning tenant",
          [b.id, b.epoch, b.version],
        )
      ).length,
    );
    return json({});
  }
  if (
    path === "/replica-target" &&
    exporters.get(hash) === b.id + ":" + b.epoch
  ) {
    const [row] = await db.query(
      "select ciphertext from replicas join cell_placement using(tenant) where tenant=$1 and epoch=$2",
      [b.id, b.epoch],
    );
    return json(
      row ? open(service.derive("replicas"), b.id, row.ciphertext) : null,
    );
  }
  const { org: owner, actor } = await teams.authorize(
    db.query,
    path,
    token,
    b.org,
    ip,
  );
  if (metrics) return alerts.metrics(owner, b.id, path === "/otlp");
  if (["/plans", "/subscribe", "/portal", "/alerts", "/replica"].includes(path))
    await audit(
      db.query,
      owner,
      actor,
      path.slice(1) + ".request",
      b.id ?? owner,
    );
  switch (path) {
    case "/plans":
      return json(await plans.configure(owner, b));
    case "/subscribe":
    case "/portal": {
      requireThat(!dev, 503);
      const { stripe } = await billing();
      return json(
        path === "/subscribe"
          ? await plans.subscribe(stripe, owner, b)
          : await plans.portal(stripe, owner),
      );
    }
    case "/alerts":
      return json(await alerts.rule(owner, b));
    case "/replica": {
      requireThat(
        (
          await db.query("select 1 from tenants where id=$1 and owner=$2", [
            b.id,
            owner,
          ])
        ).length,
        404,
      );
      if (b.remove === true)
        await db.query("delete from replicas where tenant=$1", [b.id]);
      else
        await db.query(
          "insert into replicas values($1,$2) on conflict(tenant) do update set ciphertext=$2",
          [b.id, seal(service.derive("replicas"), b.id, replica(b))],
        );
      return json({});
    }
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
        "select balance,coalesce(tier,'prepaid') tier,cells,soft,hard,auto_topup from accounts left join plans on owner=id where id=$1",
        [owner],
      );
      requireThat(account, 403);
      return json({
        ...account,
        operations: token.startsWith("vs.") && (await ops.hasSession(token)),
        regions: ["iad", "fra", "sin"].filter((k) =>
          Object.hasOwn(service.hosts, k),
        ),
        dev,
        quorum: !!quorum,
        tenants: await db.query(
          `select t.id,t.name,t.credential_version,p.epoch,e.host,p.backup_at,p.engine_version,p.desired_version,p.upgrade_ok,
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
    case "/provision": {
      const input = parseJsonBody(provisionSchema, b);
      requireThat(Object.hasOwn(service.hosts, region(input.region)), 400);
      if (
        !dev &&
        (
          await db.query(
            "select 1 from plans where owner=$1 and auto_topup and not exists(select 1 from tenants where owner=$1 and operation=$2)",
            [owner, input.operation],
          )
        ).length
      ) {
        await plans.refill((await billing()).stripe, owner, input.operation);
      }
      return json(
        await service.provision(
          owner,
          input.name,
          input.operation,
          actor,
          input.region,
        ),
      );
    }
    case "/signing-key":
    case "/inspect":
    case "/replay":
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
        path === "/sync" ? "sync.request" : path.slice(1),
        b.id,
      );
      if (path === "/signing-key")
        return json({ signingKey: service.derive("signing:" + b.id) });
      if (path !== "/sync") {
        requireThat(
          !dev &&
            new URL(service.hosts[cell.host]).protocol === "https:" &&
            typeof b.run === "string" &&
            /^[\w-]{1,128}$/.test(b.run),
          400,
        );
        const result = await fetch(
          service.hosts[cell.host] + path + "/" + b.id,
          {
            method: "POST",
            headers: {
              authorization:
                "Bearer " + service.derive("admin:" + cell.epoch + ":" + b.id),
              "X-Vein-Cell-Epoch": String(cell.epoch),
            },
            body: JSON.stringify({ run: b.run }),
            redirect: "error",
            signal: AbortSignal.timeout(6000),
          },
        );
        requireThat(result.ok, result.status);
        return json(await result.json());
      }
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
    case "/issue": {
      const input = parseJsonBody(issueKeySchema, b);
      return json(
        await service.changeKey(owner, input.id, undefined, undefined, actor),
      );
    }
    case "/revoke": {
      const input = parseJsonBody(revokeKeySchema, b);
      const result = await service.changeKey(
        owner,
        input.id,
        input.keyId,
        (version) => invalidate(input.id, version),
        actor,
      );
      return json(result);
    }
    case "/checkout": {
      const input = parseJsonBody(checkoutSchema, b);
      if (!dev)
        return json(
          await (await billing()).create(owner, input.cents, input.operation),
        );
      await service.credit(owner, input.cents, "demo:" + input.operation);
      return json({});
    }
    default:
      throw new Response(null, { status: 404 });
  }
}

const app = new Hono<{ Variables: { clientIp?: string } }>();

app.use("*", async (c, next) => {
  const reqOrigin = c.req.header("origin");
  const devHosts = new Set([localHost, `localhost:${localPort}`]);
  const devOrigins = new Set([
    localOrigin,
    `http://localhost:${localPort}`,
    "http://localhost:5173",
  ]);
  const origin = dev
    ? reqOrigin && devOrigins.has(reqOrigin)
      ? reqOrigin
      : localOrigin
    : "https://app.vein.run";
  if (
    (dev && !devHosts.has(c.req.header("host") ?? "")) ||
    (reqOrigin && reqOrigin !== origin)
  ) {
    return c.body(null, 403);
  }
  await next();
  const path = c.req.path;
  if (
    !path.startsWith("/ops") &&
    path !== "/healthz" &&
    c.req.method !== "OPTIONS"
  ) {
    ops.traffic.record(c.res.status);
    if (c.res.status >= 500) {
      if (path === "/renew")
        ops.logs.add("quorum", "error", "Quorum unavailable");
      else ops.logs.add("control-plane", "error", "Request failed");
    }
  }
  c.res.headers.set("Access-Control-Allow-Origin", origin);
  c.res.headers.set("Access-Control-Allow-Credentials", "true");
  c.res.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  c.res.headers.set("Access-Control-Allow-Methods", "GET, POST");
  c.res.headers.set("Access-Control-Expose-Headers", "X-Next-Cursor");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

app.onError((err) => {
  if (err instanceof Response) return err;
  const code = (err as { code?: string })?.code;
  return new Response(null, { status: code === "23505" ? 409 : 500 });
});

app.options("*", (c) => c.body(null, 204));
app.get("/healthz", (c) => c.json({}));

app.all("/api/auth/*", (c) => {
  if (!customerAuth) return c.body(null, 503);
  return customerAuth.handler(c.req.raw);
});

app.all("/ops/*", (c) => ops.handle(c.req.raw));

app.all("*", async (c) => {
  const ip = (c.env as { ip?: string } | undefined)?.ip;
  try {
    return await api(c.req.raw, ip);
  } catch (err) {
    if (err instanceof Response) return err;
    const code = (err as { code?: string })?.code;
    return new Response(null, { status: code === "23505" ? 409 : 500 });
  }
});

Bun.serve({
  hostname: dev ? "127.0.0.1" : "0.0.0.0",
  port: dev ? localPort : 8080,
  maxRequestBodySize: 262144,
  fetch(req, server) {
    const ip = clientIP(req, server.requestIP(req)?.address, ingress);
    return app.fetch(req, { ip });
  },
});
console.log(
  dev ? "Local console " + localOrigin : "Control plane listening on 8080",
);
