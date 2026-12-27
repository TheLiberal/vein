import { gateway } from "./connect";
import { alarms, retentionSeconds } from "./retention";
import type {
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { cellToken, digest, dispatchControl, verify, validEventKey, type Route } from "../route";
interface Env {
  WATERMARK_TOKEN?: string;
  JOURNAL: DurableObjectNamespace;
  DIRECTORY: string;
  EDGE_TOKEN: string;
  ROUTE_SECRET: string;
}
const fail = (status: number) => new Response(null, { status });
export async function bounded(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) throw fail(400);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "",
    size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > 98304) {
      await reader.cancel();
      throw fail(413);
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}
function managementScope(method: string, pathname: string) {
  if (
    method === "POST" &&
    /^\/v1\/snapshot\/(prepare|import|status|activate)$/.test(pathname)
  )
    return "owner" as const;
  if (method === "GET" && pathname === "/v1/snapshot") return "owner" as const;
  if (
    (method === "GET" &&
      /^\/(health|metrics|v1\/(envs|webhooks|apps|events|functions|runs(\/[\w-]+(\/logs|\/steps\/[^/]+)?)?))$/.test(
        pathname,
      )) ||
    (method === "POST" &&
      /^\/v1\/preview\/(cancel-fn|delete-env|replay-failed)$/.test(pathname))
  )
    return "read" as const;
  if (
    method === "POST" &&
    (dispatchControl(pathname) ||
      /^\/(api\/v1\/apps\/sync|e\/cloud|v1\/(runs\/[\w-]+\/(cancel|replay)|bulk\/(cancel-fn|delete-env|replay-failed)|realtime\/publish))$/.test(
        pathname,
      ))
  )
    return "write" as const;
  return null;
}

async function management(req: Request, env: Env) {
  let tenant = req.headers.get("x-vein-tenant-id");
  const auth = req.headers.get("authorization") ?? "";
  const scoped = /^Bearer vein_(ro|rw)_([a-f0-9-]{36})_[\w-]{43}$/.exec(auth);
  if (scoped) {
    if (tenant !== null && tenant !== scoped[2]) return fail(403);
    tenant = scoped[2];
  }
  if (!tenant || !auth.startsWith("Bearer ")) return null;
  const url = new URL(req.url);
  const scope = managementScope(req.method, url.pathname);
  if (
    scoped &&
    (!scope || scope === "owner" || (scoped[1] === "ro" && scope !== "read"))
  )
    return fail(403);
  if (!scope) return null;
  const inventory = /^\/v1\/(envs|webhooks)$/.exec(url.pathname)?.[1];
  const action = url.pathname.match(
    /^\/v1\/snapshot\/(prepare|import|status|activate)$/,
  )?.[1];
  const importing = !!action;
  const query = url.searchParams;
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tenant))
    return fail(401);
  const token = auth.slice(7);
  if (!token || /\s/.test(token)) return fail(401);
  const authRes = await fetch(env.DIRECTORY + "/management/authorize", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.EDGE_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: tenant,
      inventory,
      importing,
      ...(importing && {
        action,
        operation: query.get("operation"),
        bytes: Number(query.get("bytes")),
        replace: query.get("replace") === "true",
        first: query.get("offset") === "0",
      }),
      token,
      scope,
      ip: req.headers.get("cf-connecting-ip") ?? undefined,
    }),
    redirect: "manual",
  });
  if (authRes.status >= 300 && authRes.status < 400) return fail(502);
  if (!authRes.ok) return fail(authRes.status);
  if (action === "prepare") {
    const { tenant: target, limit } = (await authRes.json()) as {
      tenant: string;
      limit: number;
    };
    if (!target || !Number.isSafeInteger(limit)) return fail(502);
    return Response.json({ tenant: target, limit });
  }
  if (inventory) {
    // Older directories ignore inventory and return a private cell grant.
    const { data } = (await authRes.json()) as { data?: unknown };
    if (!Array.isArray(data)) return fail(502);
    return Response.json(
      { data },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const { origin, epoch, grant } = (await authRes.json()) as {
    origin: string;
    epoch: number;
    grant: string;
  };
  const target = origin + "/manage/" + tenant + url.pathname + url.search;
  const headers = new Headers({
    Authorization: "Bearer " + grant,
    "X-Vein-Tenant-Id": tenant,
    "X-Vein-Cell-Epoch": String(epoch),
  });
  if (importing)
    headers.set("X-Vein-SHA256", req.headers.get("X-Vein-SHA256") ?? "");
  const envHeader = req.headers.get("x-inngest-env");
  if (envHeader !== null) headers.set("X-Inngest-Env", envHeader);
  const contentType = req.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  const res = await fetch(target, {
    method: req.method,
    headers,
    body: req.method === "GET" ? undefined : req.body,
    redirect: "manual",
  });
  return res.status >= 300 && res.status < 400 ? fail(502) : res;
}

export default {
  async fetch(req: Request, env: Env) {
    if (/^Bearer vein_(ro|rw)_/.test(req.headers.get("authorization") ?? ""))
      return (await management(req, env)) ?? fail(403);
    const session = await gateway(req, env, bounded);
    if (session) return session;
    const managed = await management(req, env);
    if (managed) return managed;
    if (req.method !== "POST") return fail(405);
    const path = new URL(req.url).pathname;
    let data;
    try {
      data = await bounded(req);
    } catch (e) {
      return e instanceof Response ? e : fail(400);
    }
    const internal = [
      "/invalidate",
      "/replay",
      "/status",
      "/watermark",
    ].includes(path);
    const prefixed = path.match(/^\/t\/([a-f0-9-]{36})(\/e\/.*)$/);
    const eventPath = prefixed?.[2] ?? path;
    const match = eventPath.match(
      /^\/e\/([a-f0-9-]{36})\.([a-f0-9]{64})\.([a-f0-9]{64})$/,
    );
    const credential =
      path === "/watermark" ? env.WATERMARK_TOKEN : env.EDGE_TOKEN;
    if (
      internal
        ? !credential ||
          (await digest(req.headers.get("authorization") ?? "")) !==
            (await digest("Bearer " + credential))
        : !match || (prefixed && prefixed[1] !== match[1])
    )
      return fail(401);
    // Journal receipts and replay currently carry no environment. Never
    // acknowledge a preview event that would later be delivered to prod.
    if (!internal && (req.headers.get("x-inngest-env") ?? "prod") !== "prod")
      return fail(400);
    const tenant = internal ? data?.tenant : match![1];
    if (
      typeof tenant !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tenant)
    )
      return fail(400);
    if (
      !internal &&
      !(await validEventKey(
        tenant + "." + match![2],
        match![3],
        env.ROUTE_SECRET,
      ))
    )
      return fail(401);
    const payload = internal
      ? data
      : {
          tenant,
          key: await digest(eventPath.slice(3)),
          events: Array.isArray(data) ? data : [data],
          token: req.headers.get("x-vein-route"),
        };
    return env.JOURNAL.get(env.JOURNAL.idFromName(tenant)).fetch(
      "https://journal" + (internal ? path : "/ingest"),
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
};
export async function deliver(
  route: Route,
  refresh: () => Promise<Route>,
  send: (r: Route) => Promise<Response>,
) {
  let result: Response;
  try {
    result = await send(route);
  } catch {
    return send(await refresh());
  }
  if ([409, 412, 421, 503].includes(result.status))
    result = await send(await refresh());
  return result;
}
export class Journal {
  private lastMiss = 0;
  private queue = Promise.resolve();
  private get storage() {
    return this.state.storage;
  }
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,body TEXT,delivered INTEGER DEFAULT 0)",
    );
    const sql = this.storage.sql;
    if (
      !sql
        .exec("pragma table_info(events)")
        .toArray()
        .some((r) => r.name === "sent")
    )
      sql.exec("alter table events add column sent integer");
    sql.exec(
      "create table if not exists progress(high integer,watermark integer,pruned integer)",
    );
    sql.exec(
      "insert into progress select coalesce(max(seq),0),0,0 from events having not exists(select 1 from progress)",
    );
    sql.exec("create index if not exists delivery on events(delivered,seq)");
  }
  private prune() {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      const rows = sql
        .exec(
          "select seq from events where delivered=1 and seq<=(select watermark from progress) and sent<=? order by seq limit 256",
          Date.now() - retentionSeconds * 1000,
        )
        .toArray();
      for (const r of rows) sql.exec("delete from events where seq=?", r.seq);
      if (rows.length)
        sql.exec("update progress set pruned=max(pruned,?)", rows.at(-1)!.seq);
    });
  }
  private serial<T>(fn: () => Promise<T>) {
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async route(
    tenant: string,
    force = false,
    initial?: string,
    journaling = false,
  ) {
    const floor = (await this.storage.get<number>("floor")) ?? 0;
    const cached = await this.storage.get<string>("route");
    if (!force) {
      for (const token of [cached, initial]) {
        if (!token) continue;
        try {
          const r = await verify(
            token,
            tenant,
            this.env.ROUTE_SECRET,
            journaling && token === cached,
          );
          if (r.version >= floor) {
            if (
              r.expires - Date.now() < 10000 &&
              Date.now() - this.lastMiss > 2000
            ) {
              this.lastMiss = Date.now();
              this.state.waitUntil(
                this.serial(() => this.route(tenant, true)).catch(() => {}),
              );
            }
            return r;
          }
        } catch {}
      }
    }
    const res = await fetch(this.env.DIRECTORY + "/route", {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.env.EDGE_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: tenant }),
      redirect: "manual",
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) throw fail(503);
    const { token } = (await res.json()) as { token: string };
    const r = await verify(token, tenant, this.env.ROUTE_SECRET);
    if (r.version < floor) throw fail(503);
    await this.storage.put({
      route: token,
      floor: Math.max(
        r.version,
        (await this.storage.get<number>("floor")) ?? 0,
      ),
    });
    return r;
  }
  fetch(req: Request) {
    return this.serial(async () => {
      const { tenant, key, events, token, version, after } =
        (await req.json()) as any;
      const path = new URL(req.url).pathname;
      const sql = this.storage.sql;
      if (path === "/invalidate") {
        if (!Number.isSafeInteger(version)) return fail(400);
        await this.storage.put(
          "floor",
          Math.max(version, (await this.storage.get<number>("floor")) ?? 0),
        );
        return Response.json({});
      }
      const progress = sql.exec("select * from progress").one();
      if (path === "/watermark") {
        if (
          !Number.isSafeInteger(after) ||
          after < 0 ||
          after > Number(progress.high)
        )
          return fail(400);
        await this.storage.setAlarm(Date.now() + 10);
        sql.exec("update progress set watermark=max(watermark,?)", after);
        sql.exec(
          "update events set sent=? where delivered=1 and sent is null and seq<=?",
          Date.now(),
          after,
        );
        return Response.json({});
      }
      if (path === "/status") {
        const groups = sql
          .exec(
            "select delivered,count(*) as total,min(seq) as first,max(seq) as last from events group by delivered",
          )
          .toArray();
        const pending = Number(
            groups.find((r) => r.delivered === 0)?.total ?? 0,
          ),
          bytes = sql.databaseSize;
        return Response.json({
          ...progress,
          groups,
          pending,
          bytes,
          alarms: alarms(pending, bytes),
        });
      }
      if (path === "/replay") {
        if (!Number.isSafeInteger(after) || after < 0) return fail(400);
        if (after < Number(progress.pruned) || after > Number(progress.high))
          return fail(409);
        await this.storage.setAlarm(Date.now() + 100);
        await this.storage.put("generation", crypto.randomUUID());
        sql.exec(
          "update events set delivered=0,sent=null where delivered=1 and seq>?",
          after,
        );
        return Response.json({});
      }
      let route = await this.route(tenant, false, token, true);
      if (!route.keys.includes(key) && Date.now() - this.lastMiss > 1000) {
        this.lastMiss = Date.now();
        route = await this.route(tenant, true);
      }
      if (!route.keys.includes(key)) return fail(401);
      if (route.expires + 120000 <= Date.now()) return fail(503);
      if (!events.length || events.length > 64) return fail(400);
      const rows = new Map<string, string>();
      const ids = [];
      for (const event of events) {
        if (
          typeof event?.name !== "string" ||
          !event.name.trim() ||
          event.name.length > 256
        )
          return fail(400);
        event.id ??= crypto.randomUUID();
        if (typeof event.id !== "string" || !/^[-\w.:]{1,128}$/.test(event.id))
          return fail(400);
        const body = JSON.stringify(event);
        if (new TextEncoder().encode(body).length > 98304) return fail(413);
        const old =
          rows.get(event.id) ??
          sql.exec("select body from events where id=?", event.id).toArray()[0]
            ?.body;
        if (old && old !== body) return fail(409);
        rows.set(event.id, body);
        ids.push(event.id);
      }
      await this.storage.put("tenant", tenant);
      if (((await this.storage.getAlarm()) ?? Infinity) > Date.now() + 100)
        await this.storage.setAlarm(Date.now() + 10);
      this.storage.transactionSync(() => {
        for (const [id, body] of rows) {
          sql.exec(
            "insert or ignore into events(seq,id,body) select high+1,?,? from progress",
            id,
            body,
          );
          sql.exec(
            "update progress set high=max(high,(select max(seq) from events))",
          );
        }
      });
      return Response.json({ ids }, { status: 202 });
    }).catch((e) => (e instanceof Response ? e : fail(503)));
  }
  // Schedule under the same queue as ingestion and replay. Keep the durable
  // alarm before the write so a failed scheduler cannot strand a new row.
  private async prepareAlarm() {
    const sql = this.storage.sql;
    const tenant = await this.storage.get<string>("tenant");
    if (!tenant) return;
    this.prune();
    const batch = sql
      .exec(
        "select seq,body from events where delivered=0 order by seq limit 16",
      )
      .toArray();
    if (!batch.length) {
      const next = sql
        .exec(
          "select min(sent) as t from events where delivered=1 and seq<=(select watermark from progress)",
        )
        .one().t;
      if (next !== null)
        await this.storage.setAlarm(
          Math.max(Date.now() + 100, Number(next) + retentionSeconds * 1000),
        );
      return;
    }
    await this.storage.setAlarm(Date.now() + 15000);
    return {
      tenant,
      batch,
      generation: await this.storage.get<string>("generation"),
    };
  }
  async alarm() {
    const work = await this.serial(() => this.prepareAlarm());
    if (!work) return;
    const { tenant, batch, generation } = work;
    const sql = this.storage.sql;
    try {
      let route = await this.serial(() => this.route(tenant));
      for (const row of batch) {
        // A signed cell request may bridge only durable quarantine rows.
        const previous = sql
          .exec(
            "select max((select pruned from progress),coalesce(max(seq),0)) as n from events where seq<? and delivered!=-1",
            row.seq,
          )
          .one().n;
        const result = await deliver(
          route,
          async () =>
            (route = await this.serial(() => this.route(tenant, true))),
          async (r) =>
            fetch(r.origin + "/ingest/" + tenant, {
              method: "POST",
              redirect: "manual",
              headers: {
                authorization:
                  "Bearer " +
                  (await cellToken(tenant, r.epoch, this.env.ROUTE_SECRET)),
                "X-Vein-Cell-Epoch": String(r.epoch),
                "X-Vein-Credential-Version": String(r.version),
                "X-Vein-Journal-Seq": String(row.seq),
                "X-Vein-Journal-Previous": String(previous),
                "content-type": "application/json",
              },
              body: String(row.body),
              signal: AbortSignal.timeout(3000),
            }),
        );
        if (generation !== (await this.storage.get<string>("generation")))
          return;
        if (!result.ok) {
          if (![400, 413, 422].includes(result.status)) return;
          sql.exec("update events set delivered=-1 where seq=?", row.seq);
          continue;
        }
        sql.exec(
          "update events set delivered=1,sent=? where seq=?",
          Date.now(),
          row.seq,
        );
      }
      await this.storage.setAlarm(Date.now() + 10);
    } catch {
      /* Durable alarm already scheduled. */
    }
  }
}
