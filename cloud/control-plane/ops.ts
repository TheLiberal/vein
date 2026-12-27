import type { DB } from "./db";
import type { Auth } from "./auth";
import type { OpsAuth } from "./ops-auth";
import { isId } from "./service";
import {
  Counters,
  Ring,
  clean,
  equal,
  signature,
  telemetryPath,
  type Telemetry,
  type Runtime,
  type Entry,
} from "./telemetry";

type Config = {
  db: DB;
  voters: DB[];
  hosts: Record<string, string>;
  machines: Map<string, string>;
  auth: Pick<Auth, "session">;
  opsAuth?: OpsAuth;
  token?: string;
  emails?: string;
  request?: typeof fetch;
};
const number = (n: unknown) => {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw Error();
  return n;
};
const optional = (n: unknown) => (n === null ? null : number(n));
function runtime(c: Runtime): Runtime {
  if (
    !isId(c.tenantId) ||
    !["serving", "starting", "sleeping", "suspended", "fenced"].includes(
      c.state,
    ) ||
    typeof c.replicating !== "boolean"
  )
    throw Error();
  return {
    tenantId: c.tenantId,
    epoch: number(c.epoch),
    pid: optional(c.pid),
    state: c.state,
    dbBytes: optional(c.dbBytes),
    walBytes: optional(c.walBytes),
    heartbeat: number(c.heartbeat),
    replicating: c.replicating,
    lastSnapshot: optional(c.lastSnapshot),
    lastReplica: optional(c.lastReplica),
    lagSeconds: optional(c.lagSeconds),
  };
}
// Project at the trust boundary too. Never relay arbitrary host JSON.
function project(h: Telemetry): Telemetry {
  if (
    typeof h.hostname !== "string" ||
    !/^[-.\w]{1,128}$/.test(h.hostname) ||
    typeof h.region !== "string" ||
    !/^[-\w]{1,32}$/.test(h.region) ||
    h.load.length !== 3
  )
    throw Error();
  return {
    hostname: h.hostname,
    region: h.region,
    load: h.load.map(number),
    cores: number(h.cores),
    uptime: number(h.uptime),
    rss: number(h.rss),
    heap: number(h.heap),
    free: number(h.free),
    total: number(h.total),
    diskFree: optional(h.diskFree),
    diskTotal: optional(h.diskTotal),
    fds: optional(h.fds),
    active: number(h.active),
    requests: number(h.requests),
    errors: number(h.errors),
    cells: h.cells.map(runtime),
    logs: h.logs
      .slice(-500)
      .map(clean)
      .filter((e) => e.component === "engine" || e.component === "host-agent"),
  };
}
async function bounded(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1048576) throw Error();
    chunks.push(chunk);
  }
  return project(JSON.parse(Buffer.concat(chunks).toString()));
}
type Host = {
  host: string;
  status: "healthy" | "degraded" | "unreachable";
  data?: Telemetry;
};
type Vote = {
  tenant: string;
  epoch: number;
  host: string;
  session: string;
  expires: Date;
  live: boolean;
};
export class Ops {
  logs = new Ring();
  traffic = new Counters();
  private until = 0;
  private snapshot?: Promise<Host[]>;
  private reachable = new Map<number, boolean>();
  private emails: Set<string>;
  constructor(private config: Config) {
    this.emails = new Set(
      config.emails
        ?.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    this.logs.add("control-plane", "info", "Control started");
  }
  async hasSession(bearer: string) {
    if (!this.emails.size) return false;
    const user = await this.config.auth.session(bearer).catch(() => null);
    return !!user && this.emails.has(user.email.toLowerCase());
  }
  async handle(req: Request) {
    const url = new URL(req.url);
    const { token, opsAuth } = this.config;
    const deny = (status: number, body?: Record<string, unknown>) =>
      body
        ? Response.json(body, { status, headers: { "cache-control": "no-store" } })
        : new Response(null, { status, headers: { "cache-control": "no-store" } });

    if (url.pathname.startsWith("/ops/auth")) {
      if (!opsAuth) return deny(503);
      return opsAuth.handler(req);
    }

    if (url.pathname === "/ops/users/invite/accept") {
      if (req.method !== "POST") return deny(405);
      if (!opsAuth) return deny(503);
      const body = (await req.json().catch(() => null)) as {
        token?: string;
        name?: string;
        password?: string;
      } | null;
      if (!body?.token || !body?.name || !body?.password) {
        return deny(400, { error: "Missing invite fields" });
      }
      try {
        return Response.json(
          await opsAuth.acceptInvite(body.token, body.name, body.password),
          { headers: { "cache-control": "no-store" } },
        );
      } catch (err) {
        return deny(400, {
          error: err instanceof Error ? err.message : "Invalid invite",
        });
      }
    }

    if (url.pathname === "/ops/me") {
      if (req.method !== "GET") return deny(405);
      if (!opsAuth) return deny(503);
      const check = await opsAuth.verify(req);
      if (check.ok) {
        return Response.json(
          { authenticated: true, mfaRequired: false, user: check.user },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (check.code === "MFA_REQUIRED") {
        return Response.json(
          { authenticated: true, mfaRequired: true, user: check.user },
          { headers: { "cache-control": "no-store" } },
        );
      }
      return Response.json(
        { authenticated: false, mfaRequired: false, code: check.code },
        { status: check.status, headers: { "cache-control": "no-store" } },
      );
    }

    // Operator User Management (RBAC: admin / superadmin)
    if (url.pathname.startsWith("/ops/users")) {
      if (!opsAuth) return deny(503);
      const check = await opsAuth.verify(req);
      if (!check.ok) return deny(check.status, { code: check.code });
      const actor = check.user;
      if (actor.role === "member") return deny(403, { error: "Forbidden" });
      try {
        if (url.pathname === "/ops/users" && req.method === "GET") {
          return Response.json(await opsAuth.listUsers(), {
            headers: { "cache-control": "no-store" },
          });
        }
        if (req.method !== "POST") return deny(405);
        const body = (await req.json().catch(() => null)) as any;
        if (!body || typeof body !== "object") return deny(400);
        if (url.pathname === "/ops/users/invite") {
          return Response.json(
            await opsAuth.inviteUser(actor, String(body.email ?? ""), body.role),
            { headers: { "cache-control": "no-store" } },
          );
        }
        if (url.pathname === "/ops/users/invite/revoke") {
          return Response.json(
            await opsAuth.revokeInvite(actor, String(body.token ?? "")),
            { headers: { "cache-control": "no-store" } },
          );
        }
        if (url.pathname === "/ops/users/update") {
          return Response.json(
            await opsAuth.updateUser(actor, String(body.id ?? ""), {
              role: body.role,
              disabled:
                typeof body.disabled === "boolean" ? body.disabled : undefined,
            }),
            { headers: { "cache-control": "no-store" } },
          );
        }
        if (url.pathname === "/ops/users/remove") {
          return Response.json(
            await opsAuth.removeUser(actor, String(body.id ?? "")),
            { headers: { "cache-control": "no-store" } },
          );
        }
        return deny(404);
      } catch (err) {
        return deny(400, {
          error: err instanceof Error ? err.message : "Operation failed",
        });
      }
    }

    const configured = token && /^\S{32,}$/.test(token);
    if (!configured && !this.emails.size && !opsAuth) return deny(503);

    let authorized = false;
    if (opsAuth) {
      const check = await opsAuth.verify(req);
      if (check.ok) {
        authorized = true;
      } else if (check.code === "MFA_REQUIRED") {
        return deny(403, { code: "MFA_REQUIRED" });
      }
    }

    if (!authorized) {
      const bearer = /^Bearer (\S+)$/.exec(
        req.headers.get("authorization") ?? "",
      )?.[1];
      if (!bearer) return deny(403);
      if (!configured || !equal(bearer, token)) {
        if (!(await this.hasSession(bearer))) return deny(403);
      }
    }

    if (req.method !== "GET") return deny(405);
    const json = (data: unknown) =>
      Response.json(data, { headers: { "cache-control": "no-store" } });
    switch (url.pathname) {
      case "/ops/overview":
        return json(await this.overview());
      case "/ops/hosts":
        return json(
          (await this.fleet()).map(({ host, status, data }) => {
            if (!data) return { host, status };
            const { logs, ...metrics } = data;
            return { host, status, ...metrics };
          }),
        );
      case "/ops/logs": {
        const params = url.searchParams;
        const limit = Number(params.get("limit") ?? 200);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
          return deny(400);
        const entries: (Entry & { host: string })[] = this.logs
          .read()
          .map((e) => ({ ...e, host: "control" }));
        for (const { host, data } of await this.fleet())
          for (const e of data?.logs ?? []) entries.push({ ...e, host });
        return json(
          entries
            .filter((e) =>
              (["level", "component", "host", "tenantId"] as const).every(
                (k) => !params.get(k) || e[k] === params.get(k),
              ),
            )
            .reverse()
            .sort((a, b) => b.timestamp - a.timestamp)
            .slice(0, limit),
        );
      }
      default:
        return deny(404);
    }
  }
  private fleet() {
    if (!this.snapshot || Date.now() >= this.until) {
      this.until = Date.now() + 2500;
      this.snapshot = Promise.all(
        Object.entries(this.config.hosts).map(
          async ([host, origin]): Promise<Host> => {
            try {
              const key = [...this.config.machines].find(
                ([, name]) => name === host,
              )?.[0];
              const url = new URL(telemetryPath, origin);
              if (
                !key ||
                url.protocol !== "https:" ||
                url.username ||
                url.password
              )
                throw Error();
              const time = Date.now().toString();
              const res = await (this.config.request ?? fetch)(url, {
                redirect: "error",
                signal: AbortSignal.timeout(1500),
                headers: {
                  "x-ops-time": time,
                  "x-ops-signature": signature(key, time),
                },
              });
              const data = await bounded(res);
              return {
                host,
                data,
                status: data.cells.some(
                  (c) =>
                    !c.replicating ||
                    c.state === "fenced" ||
                    (c.lagSeconds ?? 0) > 120,
                )
                  ? "degraded"
                  : "healthy",
              };
            } catch {
              return { host, status: "unreachable" };
            }
          },
        ),
      );
    }
    return this.snapshot;
  }
  private async voter(db: DB, index: number) {
    const rows = (await Promise.race([
      db
        .query(
          "select tenant,epoch,host,session,expires,not sealed and expires>clock_timestamp() as live from votes",
        )
        .catch(() => null),
      Bun.sleep(1500).then(() => null),
    ])) as Vote[] | null;
    const previous = this.reachable.get(index);
    if (previous !== !!rows) {
      this.reachable.set(index, !!rows);
      if (!rows || previous === false)
        this.logs.add(
          "quorum",
          rows ? "info" : "warn",
          rows ? "Voter recovered" : "Voter unreachable",
        );
    }
    return rows;
  }
  private async overview() {
    const { db, voters } = this.config;
    const [hosts, ballots, placements, [counts], [usage], audit, failovers] =
      await Promise.all([
        this.fleet(),
        Promise.all(voters.map((v, i) => this.voter(v, i))),
        db.query(`select p.tenant,p.epoch,e.host,p.backup_at,l.session,l.expires,
 (v.archived is not null or coalesce(v.expires<=now(),false)) archived
 from cell_placement p join epochs e using(tenant,epoch) join tenants t on t.id=p.tenant
 left join environments v on v.cell=p.tenant left join leases l on l.tenant=p.tenant and l.epoch=p.epoch
 where t.reservation!='released' order by e.host,p.tenant`),
        db.query(
          "select count(*)::int as tenants from tenants where reservation!='released'",
        ),
        db.query(
          `select coalesce(sum(runs),0)::text runs,coalesce(sum(steps),0)::text steps,coalesce(sum(egress_bytes),0)::text egress from usage_ledger where recorded_at>=now()-interval '24 hours'`,
        ),
        db.query(
          "select action,created_at from audit_logs order by id desc limit 20",
        ),
        db.query(
          "select subject,created_at from audit_logs where action='promote' order by id desc limit 10",
        ),
      ]);
    const votes = new Map<string, number[]>();
    for (const rows of ballots)
      for (const v of rows ?? []) {
        if (!v.live) continue;
        const key = JSON.stringify([v.tenant, v.epoch, v.host, v.session]);
        const list = votes.get(key) ?? [];
        list.push(new Date(v.expires).getTime());
        votes.set(key, list);
      }
    const now = Date.now();
    const cells = placements.map(
      ({ tenant, epoch, host, session, expires, archived, backup_at }) => {
        const live = (
          votes.get(JSON.stringify([tenant, epoch, host, session])) ?? []
        )
          .filter((t) => t > now)
          .sort((a, b) => b - a);
        const expiry = voters.length ? live[1] : new Date(expires).getTime();
        return {
          tenant,
          epoch,
          host,
          archived,
          backupAt: backup_at,
          votes: live.length,
          expires: expiry > now ? expiry : null,
        };
      },
    );
    const leases = cells.flatMap((c) => (c.expires ? [c.expires] : []));
    const healthy = hosts.filter((h) => h.status === "healthy").length;
    const traffic = { ...this.traffic };
    for (const h of hosts)
      if (h.data) {
        traffic.requests += h.data.requests;
        traffic.errors += h.data.errors;
      }
    return {
      tenants: counts.tenants,
      active: hosts.reduce((n, h) => n + (h.data?.active ?? 0), 0),
      archived: cells.filter((c) => c.archived).length,
      pools: { total: hosts.length, healthy, degraded: hosts.length - healthy },
      voters: ballots.map((rows, i) => ({
        id: i + 1,
        reachable: !!rows,
        votes: rows?.length,
        live: rows?.filter((r) => r.live).length,
        epochs: rows && new Set(rows.map((r) => r.epoch)).size,
      })),
      leases: {
        active: leases.length,
        soonest: leases.length ? Math.min(...leases) : null,
      },
      cells,
      usage,
      traffic,
      audit: audit.map((r) => ({
        action: /^[a-z_.-]{1,48}$/.test(r.action) ? r.action : "other",
        at: r.created_at,
      })),
      failovers: failovers.map((r) => ({
        tenant: isId(r.subject) ? r.subject : null,
        at: r.created_at,
      })),
    };
  }
}
