import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { digest } from "../route";
import { Alerts } from "./alerts";
import { Auth, cleanup, config } from "./auth";
import { Billing } from "./billing";
import { createCustomerAuth } from "./customer-auth";
import {
  catalog,
  createDrizzle,
  local,
  localPostgres,
  seedDemo,
} from "./db";
import { Environments } from "./envs";
import { createMailer } from "./mail";
import { Ops } from "./ops";
import { createOpsAuth } from "./ops-auth";
import { Plans } from "./plans";
import { Quorum } from "./quorum";
import type { AppEnv, ControlPlaneDeps } from "./routes/context";
import { createInfraRoutes } from "./routes/infra";
import { createManagementRoutes } from "./routes/management";
import { createWebhookRoutes } from "./routes/webhooks";
import { requireThat, Service, uuid } from "./service";
import { clientIP, Teams } from "./teams";
import { Sources } from "./webhooks";

const dev = process.argv.includes("--local");
const localPort = Number(process.env.LOCAL_PORT ?? "4317");
const localHost = `127.0.0.1:${localPort}`;
const localOrigin = `http://${localHost}`;
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw Error("Missing " + k);
  return v;
};

const pgUrl = dev ? process.env.LOCAL_DATABASE_URL : env("DATABASE_URL");
const drizzleDb = pgUrl ? createDrizzle(pgUrl, dev) : undefined;
const db = dev
  ? drizzleDb
    ? await localPostgres(drizzleDb.pool)
    : await local()
  : drizzleDb!.db;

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

const timers: ReturnType<typeof setInterval>[] = [];

if (!dev)
  timers.push(
    setInterval(
      () =>
        service
          .releaseExpired()
          .catch(() => console.error("Reservation reconciliation failed")),
      60000,
    ),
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
  timers.push(
    setInterval(
      () => cleanup(db.query).catch(() => console.error("Auth cleanup failed")),
      60000,
    ),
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

let connection: Promise<Billing> | undefined;
function billing() {
  return (connection ??= Billing.connect(
    service,
    env("STRIPE_SECRET_KEY"),
    env("STRIPE_WEBHOOK_SECRET"),
  ).catch(() => {
    connection = undefined;
    throw new HTTPException(503);
  }));
}

if (dev) await seedDemo(db);

const plans = new Plans(db);
const alerts = new Alerts(service);
if (!dev)
  timers.push(
    setInterval(
      () => alerts.flush().catch(() => console.error("Alert sweep failed")),
      15000,
    ),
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
  timers.push(
    setInterval(
      () =>
        environments
          .tick()
          .catch(() => console.error("Environment reconciliation failed")),
      60000,
    ),
  );

const admin = process.env.OPS_ADMIN_TOKEN;
const dedicated =
  !!admin &&
  ![
    edge,
    operator,
    mirrorToken,
    retirementToken,
    watermarkToken,
    service.root,
    service.signer,
  ].includes(admin);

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

const deps: ControlPlaneDeps = {
  dev,
  db,
  quorum,
  service,
  auth,
  customerAuth,
  teams,
  plans,
  alerts,
  environments,
  sources,
  ops,
  billing,
  invalidate,
  machines,
  exporters,
  edge,
  mirrorToken,
  watermarkToken,
  retirementToken,
  operator,
};

// Idiomatic Hono application
const app = new Hono<AppEnv>();

const devHosts = new Set([localHost, `localhost:${localPort}`]);
const devOrigins = [
  localOrigin,
  `http://localhost:${localPort}`,
  "http://localhost:5173",
];

// Host guard in local mode
app.use("*", async (c, next) => {
  if (dev && !devHosts.has(c.req.header("host") ?? "")) {
    return c.body(null, 403);
  }
  await next();
});

// Built-in Hono middleware: CORS, security headers, body size limit
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (!dev) return origin === "https://app.vein.run" ? origin : null;
      return devOrigins.includes(origin) ? origin : localOrigin;
    },
    credentials: true,
    allowHeaders: ["Authorization", "Content-Type"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    exposeHeaders: ["X-Next-Cursor"],
  }),
);
app.use(
  "*",
  secureHeaders({
    xContentTypeOptions: "nosniff",
  }),
);
app.use("*", bodyLimit({ maxSize: 256 * 1024 }));

// Cache-control + traffic/error accounting middleware
app.use("*", async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "no-store");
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
});

// Unified Hono error handler
app.onError((err) => {
  if (err instanceof HTTPException) return err.getResponse();
  if (err instanceof Response) return err;
  const code = (err as { code?: string })?.code;
  return new Response(null, { status: code === "23505" ? 409 : 500 });
});

// Health & Better Auth mounts
app.get("/healthz", (c) => c.json({}));

app.all("/api/auth/*", (c) => {
  if (!customerAuth) return c.body(null, 503);
  return customerAuth.handler(c.req.raw);
});

app.all("/ops/*", (c) => ops.handle(c.req.raw));

// Modular sub-routers
app.route("/", createWebhookRoutes(deps));
app.route("/", createInfraRoutes(deps));
app.route("/", createManagementRoutes(deps));

// Local dev SPA static serving (fallback for GET routes)
if (dev) {
  app.get("*", async (c) => {
    const path = c.req.path;
    if (path.includes("..")) return c.body(null, 400);
    const dist = import.meta.dir + "/../console/dist";
    const file = Bun.file(dist + (path === "/" ? "/index.html" : path));
    if (await file.exists()) return new Response(file);
    const fallback = Bun.file(dist + "/index.html");
    if (await fallback.exists()) return new Response(fallback);
    return c.body(null, 404);
  });
}

export type AppType = typeof app;

const server = Bun.serve({
  hostname: dev ? "127.0.0.1" : "0.0.0.0",
  port: dev ? localPort : 8080,
  maxRequestBodySize: 262144,
  fetch(req, srv) {
    const ip = clientIP(req, srv.requestIP(req)?.address, ingress);
    return app.fetch(req, { ip });
  },
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully…`);
  for (const t of timers) clearInterval(t);
  await server.stop(true);
  await Promise.allSettled([
    db.close?.(),
    ...voters.map((v) => v.close?.()),
  ]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

console.log(
  dev ? "Local console " + localOrigin : "Control plane listening on 8080",
);
