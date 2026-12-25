import type {
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { cellToken, digest, verify, validEventKey, type Route } from "../route";
interface Env {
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
export default {
  async fetch(req: Request, env: Env) {
    if (req.method !== "POST") return fail(405);
    const path = new URL(req.url).pathname;
    let data;
    try {
      data = await bounded(req);
    } catch (e) {
      return e instanceof Response ? e : fail(400);
    }
    const internal = ["/invalidate", "/replay", "/status"].includes(path);
    const match = path.match(
      /^\/e\/([a-f0-9-]{36})\.([a-f0-9]{64})\.([a-f0-9]{64})$/,
    );
    if (
      internal
        ? !env.EDGE_TOKEN ||
          (await digest(req.headers.get("authorization") ?? "")) !==
            (await digest("Bearer " + env.EDGE_TOKEN))
        : !match
    )
      return fail(401);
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
          key: await digest(path.slice(3)),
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
      if (path === "/status")
        return Response.json(
          sql
            .exec(
              "select delivered,count(*) as total,min(seq) as first,max(seq) as last from events group by delivered",
            )
            .toArray(),
        );
      if (path === "/replay") {
        if (!Number.isSafeInteger(after) || after < 0) return fail(400);
        await this.storage.setAlarm(Date.now() + 100);
        await this.storage.put("generation", crypto.randomUUID());
        sql.exec("update events set delivered=0 where seq>?", after);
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
      if ((await this.storage.getAlarm()) === null)
        await this.storage.setAlarm(Date.now() + 10);
      this.storage.transactionSync(() => {
        for (const [id, body] of rows)
          sql.exec(
            "insert or ignore into events(id,body) values(?,?)",
            id,
            body,
          );
      });
      return Response.json({ ids }, { status: 202 });
    }).catch((e) => (e instanceof Response ? e : fail(503)));
  }
  async alarm() {
    const sql = this.storage.sql;
    const tenant = await this.storage.get<string>("tenant");
    if (!tenant) return;
    const batch = sql
      .exec(
        "select seq,body from events where delivered=0 order by seq limit 16",
      )
      .toArray();
    if (!batch.length) return;
    await this.storage.setAlarm(Date.now() + 15000);
    try {
      const generation = await this.storage.get<string>("generation");
      let route = await this.serial(() => this.route(tenant));
      for (const row of batch) {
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
        sql.exec("update events set delivered=1 where seq=?", row.seq);
      }
      await this.storage.setAlarm(Date.now() + 10);
    } catch {
      /* Durable alarm already scheduled. */
    }
  }
}
