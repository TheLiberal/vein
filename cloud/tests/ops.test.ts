import { test, expect } from "bun:test";
import { local, type DB } from "../control-plane/db";
import { Ops } from "../control-plane/ops";
import { Ring, signature, telemetryPath } from "../control-plane/telemetry";
import { telemetry, drain, logs, replicaTimes } from "../host-agent/telemetry";
import { digest } from "../route";

const token = crypto.randomUUID(),
  secret = crypto.randomUUID(),
  tenant = crypto.randomUUID();
const auth = {
  session: async (s: string) => {
    if (s !== "session") throw Error();
    return { email: "ops@example.org" };
  },
};
const base = {
  hosts: {},
  voters: [],
  machines: new Map<string, string>(),
  auth,
  db: {} as DB,
};
function get(ops: Ops, path: string, bearer: string = token) {
  return ops.handle(
    new Request("https://control/ops/" + path, {
      headers: { authorization: "Bearer " + bearer },
    }),
  );
}
test("every ops route fails closed, including unknown routes", async () => {
  for (const path of ["overview", "hosts", "logs", "future"]) {
    expect((await get(new Ops(base), path)).status).toBe(503);
    const ops = new Ops({ ...base, token });
    for (const value of ["", crypto.randomUUID(), "tenant-token", "session"])
      expect((await get(ops, path, value)).status).toBe(403);
    expect(
      (await ops.handle(new Request("https://control/ops/" + path))).status,
    ).toBe(403);
  }
  const allowed = new Ops({ ...base, emails: " OPS@example.org " });
  expect((await get(allowed, "hosts", "session")).status).toBe(200);
  expect((await get(allowed, "hosts", "ops@example.org")).status).toBe(403);
  expect(
    (
      await get(
        new Ops({ ...base, emails: "other@example.org" }),
        "hosts",
        "session",
      )
    ).status,
  ).toBe(403);
});
test("bounded diagnostics never store arbitrary engine output", async () => {
  const ring = new Ring(2);
  ring.add("host-agent", "info", "Agent started");
  await drain(
    new Response(
      "vein: FENCED! Bearer " +
        secret +
        "\n" +
        '{"payload":"private","key":"signing"} postgres://foo\n',
    ).body!,
    tenant,
    ring,
  );
  expect(ring.read().map((r) => r.message)).toEqual([
    "Fenced",
    "Output redacted",
  ]);
  const small = new Ring(500, 200);
  for (let i = 0; i < 1000; i++)
    small.add("engine", "info", "Listening", tenant);
  expect(small.read()).toHaveLength(1);
  expect(JSON.stringify(ring.read())).not.toMatch(
    /Bearer|private|signing|postgres/,
  );
});
const key = await digest(secret);
async function probe(time = Date.now(), sig = signature(key, String(time))) {
  const req = new Request("https://iad" + telemetryPath, {
    headers: { "x-ops-time": String(time), "x-ops-signature": sig },
  });
  return telemetry(
    req,
    [
      {
        id: tenant,
        epoch: 1,
        file: import.meta.path,
        heartbeat: Date.now(),
        serving: true,
        suspended: false,
        lease: { active: () => true },
        runtime: () => ({
          pid: 42,
          replicating: true,
          lastSnapshot: null,
          lastReplica: null,
          lagSeconds: null,
        }),
      },
    ],
    secret,
    import.meta.dir,
  );
}
test("telemetry checks signature and freshness, exposes metrics and no cell secrets", async () => {
  expect((await probe(Date.now(), "bad")).status).toBe(403);
  expect((await probe(Date.now() - 60000)).status).toBe(403);
  const data = (await (await probe()).json()) as any;
  expect(data.active).toBe(1);
  expect(data.diskTotal).toBeGreaterThan(0);
  expect(data.cells[0].dbBytes).toBeGreaterThan(0);
  expect(JSON.stringify(data)).not.toContain(secret);
  const times = await replicaTimes(
    {
      list: async () => ({
        contents: [9, 0].map((level, i) => ({
          key: "x/000" + level + "/0000000000000001-0000000000000002.ltx",
          lastModified: new Date(1000 + i).toISOString(),
        })),
      }),
    } as unknown as Bun.S3Client,
    "x/",
  );
  expect(times).toEqual({ lastSnapshot: 1000, lastReplica: 1001 });
});
test("signed fanout isolates failures, strips untrusted fields and filters the merged tail", async () => {
  logs.add("engine", "error", "Fenced", tenant);
  const request = async (input: URL, init: RequestInit) => {
    if (input.hostname === "down") throw Error(secret);
    const res = await telemetry(new Request(input, init), [], secret);
    const body = (await res.json()) as any;
    body.secret = secret;
    body.logs.push({
      timestamp: Date.now(),
      level: "info",
      component: "engine",
      message: secret,
    });
    return Response.json(body);
  };
  const ops = new Ops({
    ...base,
    token,
    hosts: { iad: "https://iad", down: "https://down" },
    machines: new Map([
      [key, "iad"],
      ["bad", "down"],
    ]),
    request: request as unknown as typeof fetch,
  });
  const hosts = (await (await get(ops, "hosts")).json()) as any[];
  expect(hosts.map((h) => h.status)).toEqual(["healthy", "unreachable"]);
  expect(hosts[0].logs).toBeUndefined();
  expect(JSON.stringify(hosts)).not.toContain(secret);
  const all = await (await get(ops, "logs")).text();
  expect(all).toContain("Control started");
  expect(all).not.toContain(secret);
  const filtered = (await (
    await get(
      ops,
      "logs?host=iad&component=engine&level=error&limit=1&tenantId=" + tenant,
    )
  ).json()) as any[];
  expect(filtered).toHaveLength(1);
  expect(filtered[0].message).toBe("Fenced");
  expect(await (await get(ops, "logs?host=down")).json()).toEqual([]);
  expect((await get(ops, "logs?limit=-1")).status).toBe(400);
});
test("overview uses live majority for the placed session, never stale catalog expiry or mismatched votes", async () => {
  const db = await local(),
    session = crypto.randomUUID();
  await db.query("insert into accounts values('a',0)");
  await db.query(
    "insert into tenants(id,owner,name,operation) values($1,'a','private',$2)",
    [tenant, crypto.randomUUID()],
  );
  await db.query("insert into epochs values($1,1,'iad')", [tenant]);
  await db.query("insert into cell_placement(tenant,epoch) values($1,1)", [
    tenant,
  ]);
  await db.query(
    "insert into leases(tenant,epoch,session,expires) values($1,1,$2,now()-interval '1 minute')",
    [tenant, session],
  );
  await db.query(
    "insert into usage_ledger values($1,$2,'prod',4,8,2,10,1,now())",
    [tenant, crypto.randomUUID()],
  );
  await db.query(
    "insert into audit_logs(owner,action,subject) values('a','promote',$1)",
    [tenant],
  );
  const expiry = Date.now() + 10000;
  const vote = {
    tenant,
    epoch: 1,
    host: "iad",
    session,
    expires: new Date(expiry),
    live: true,
  };
  const voters = [
    { query: async () => [vote] },
    { query: async () => [{ ...vote, expires: new Date(expiry + 5000) }] },
    {
      query: async () => {
        throw Error(secret);
      },
    },
  ] as unknown as DB[];
  const ops = new Ops({ ...base, db, voters, token });
  const overview = async () =>
    (await (await get(ops, "overview")).json()) as any;
  const data = await overview();
  expect(data.leases).toEqual({ active: 1, soonest: expiry });
  expect(data.voters[2].reachable).toBe(false);
  expect(data.usage.runs).toBe("4");
  expect(data.failovers[0].tenant).toBe(tenant);
  expect(JSON.stringify(data)).not.toContain(session);
  expect(JSON.stringify(data)).not.toContain(secret);
  voters[1].query = async () => [{ ...vote, session: crypto.randomUUID() }];
  expect((await overview()).leases.active).toBe(0);
}, 15000);

test("stopped sidecars degrade the pool and malformed hosts cannot supply metrics", async () => {
  const data = (await (await probe()).json()) as any;
  data.cells[0].replicating = false;
  data.cells[0].signing = secret;
  const request = async (input: URL, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeDefined();
    if (input.hostname === "broken")
      return Response.json({ ...data, rss: secret });
    return Response.json(data);
  };
  const ops = new Ops({
    ...base,
    token,
    hosts: { iad: "https://iad", other: "https://broken" },
    machines: new Map([
      [key, "iad"],
      ["another", "other"],
    ]),
    request: request as unknown as typeof fetch,
  });
  const hosts = (await (await get(ops, "hosts")).json()) as any[];
  expect(hosts.map((h) => h.status)).toEqual(["degraded", "unreachable"]);
  expect(JSON.stringify(hosts)).not.toContain(secret);
  expect(hosts[0].cells[0].replicating).toBe(false);
});
test("partial replica listings never claim freshness", async () => {
  await expect(
    replicaTimes(
      { list: async () => ({ isTruncated: true }) } as unknown as Bun.S3Client,
      "x/",
    ),
  ).rejects.toThrow();
});
