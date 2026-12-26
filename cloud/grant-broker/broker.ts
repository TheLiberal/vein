import { STS } from "./sts";
import { Database } from "bun:sqlite";
import { prefix } from "../host-agent/backup";
import { digest } from "../route";
import { requireThat, isId, uuid } from "../control-plane/service";
export function env(name: string) {
  const v = process.env[name];
  if (!v) throw Error("missing " + name);
  return v;
}
export async function post(
  url: string,
  token: string,
  body: object,
  timeout = 6000,
) {
  requireThat(new URL(url).protocol === "https:" && token.length >= 32, 500);
  const r = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  requireThat(r.ok, r.status);
  return (await r.json()) as any;
}
type Keys = {
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_SESSION_TOKEN: string;
};
export interface Adapter {
  mint(path: string): Promise<Keys>;
  revoke(path: string, until: number): Promise<boolean>;
}
const ttl = 900;
export class R2 implements Adapter {
  async mint(path: string) {
    const res = await post(
      "https://api.cloudflare.com/client/v4/accounts/" +
        env("CF_ACCOUNT_ID") +
        "/r2/temp-access-credentials",
      env("CF_API_TOKEN"),
      {
        bucket: env("R2_BUCKET"),
        parentAccessKeyId: env("R2_PARENT_ACCESS_KEY_ID"),
        permission: "object-read-write",
        prefixes: [path],
        ttlSeconds: ttl,
      },
    );
    requireThat(
      res.success &&
        res.result?.accessKeyId &&
        res.result.secretAccessKey &&
        res.result.sessionToken,
      502,
    );
    return {
      AWS_ACCESS_KEY_ID: res.result.accessKeyId,
      AWS_SECRET_ACCESS_KEY: res.result.secretAccessKey,
      AWS_SESSION_TOKEN: res.result.sessionToken,
    };
  }
  async revoke(_: string, until: number) {
    return Date.now() >= until;
  }
}
export class Loopback implements Adapter {
  keys = new Map<string, string>();
  async mint(path: string) {
    const key = uuid();
    this.keys.set(key, path);
    return {
      AWS_ACCESS_KEY_ID: key,
      AWS_SECRET_ACCESS_KEY: uuid(),
      AWS_SESSION_TOKEN: uuid(),
    };
  }
  async revoke(path: string) {
    for (const [k, p] of this.keys) if (p === path) this.keys.delete(k);
    return true;
  }
}
type RequestData = { id: string; epoch: number; host: string; session: string };
export function broker(
  db: Database,
  adapter: Adapter,
  hosts: Map<string, string>,
  operator: string,
  control: (route: string, data: RequestData) => Promise<unknown>,
) {
  requireThat(operator.length >= 32, 500);
  db.run("pragma synchronous=FULL");
  db.run(
    "create table if not exists grants(path text primary key,closed integer,until_ms integer,destination text)",
  );
  return async (req: Request) => {
    try {
      const auth = req.headers.get("authorization") ?? "";
      requireThat(
        req.method === "POST" &&
          auth.startsWith("Bearer ") &&
          auth.length >= 39,
        401,
      );
      const key = await digest(auth.slice(7)),
        route = new URL(req.url).pathname;
      const b = (await req.json()) as RequestData;
      const path = prefix(b.id, b.epoch);
      if (route === "/retire") {
        requireThat(
          key === (await digest(operator)) && typeof b.host === "string",
          403,
        );
        await control("/seal", b);
        // A mint racing retirement cannot return keys after closure. Unknown
        // prefixes require reconciliation (e.g. lost broker disk or static fleet).
        const row = db
          .query(
            "update grants set closed=1,destination=? where path=? and (destination is null or destination=?) returning until_ms",
          )
          .get(b.host, path, b.host) as { until_ms: number } | null;
        requireThat(row);
        if (!(await adapter.revoke(path, row.until_ms)))
          return Response.json({ retired: false, retryAt: row.until_ms });
        await control("/retired", b);
        return Response.json({ retired: true });
      }
      const host = hosts.get(key);
      requireThat(route === "/grant" && host && isId(b.session), 403);
      await control("/grant-check", { ...b, host });
      db.run("insert or ignore into grants values(?,0,0,null)", [path]);
      requireThat(
        db.query("select 1 from grants where path=? and closed=0").get(path),
      );
      const started = Date.now(),
        keys = await adapter.mint(path);
      // Persist an upper bound before exposing any secret. Timeouts or
      // crashes before this point cannot deliver credentials to a caller.
      requireThat(
        db.run(
          "update grants set until_ms=max(until_ms,?) where path=? and closed=0",
          [Date.now() + (ttl + 60) * 1000, path],
        ).changes,
      );
      return Response.json(
        { ...keys, prefix: path, expires: started + ttl * 1000 },
        { headers: { "cache-control": "no-store" } },
      );
    } catch (e) {
      return e instanceof Response ? e : new Response(null, { status: 503 });
    }
  };
}
if (import.meta.main) {
  const hosts = new Map<string, string>(
    Object.entries(JSON.parse(env("GRANT_HOST_DIGESTS"))),
  );
  const operator = env("BROKER_OPERATOR_TOKEN");
  requireThat(
    !hosts.has(await digest(operator)) && operator !== env("RETIREMENT_TOKEN"),
    500,
  );
  Bun.serve({
    port: 443,
    tls: { cert: Bun.file(env("TLS_CERT")), key: Bun.file(env("TLS_KEY")) },
    maxRequestBodySize: 4096,
    fetch: broker(
      new Database(env("GRANT_DB"), { create: true }),
      process.env.GRANT_PROVIDER === "sts"
        ? new STS(env("R2_BUCKET"), env("STS_ROLE_ARN"))
        : new R2(),
      hosts,
      operator,
      (route, b) =>
        post(new URL(route, env("DIRECTORY")).href, env("RETIREMENT_TOKEN"), b),
    ),
  });
}
