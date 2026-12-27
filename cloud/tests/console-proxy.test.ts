import { Auth } from "../control-plane/auth";
import { Teams } from "../control-plane/teams";
import { digest } from "../route";
import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { local } from "../control-plane/db";
import { Service, uuid } from "../control-plane/service";
import { tenantProxy } from "../control-plane/proxy";
import { localCommand, consoleRequest, blockers } from "../host-agent/console";

let service: Service, tenant: string, teams: Teams;
const session = uuid();
let leased = true;
beforeAll(async () => {
  const db = await local();
  await db.query("insert into accounts values('one',5800),('two',0)");
  teams = new Teams(
    new Auth(db, uuid(), { origin: "https://app.vein.run" }),
    new Map([
      [await digest("one"), "one"],
      [await digest("two"), "two"],
    ]),
  );
  service = new Service(
    db,
    uuid(),
    uuid(),
    { iad: "https://pool.test" },
    2,
    true,
    {
      async verify(id, epoch, host, s) {
        expect([id, epoch, host, s]).toEqual([tenant, 1, "iad", session]);
        if (!leased) throw new Response(null, { status: 425 });
      },
      async claim() {},
      async seal() {},
      async renew() {},
    },
  );
  tenant = (await service.provision("one", "test", uuid())).tenant;
  await db.query(
    "insert into leases(tenant,epoch,session,expires,ready) values($1,1,$2,now(),true)",
    [tenant, session],
  );
}, 30000);

function proxy(path: string, b: object, send: typeof fetch, owner = "one") {
  return tenantProxy(
    service,
    teams,
    owner,
    "/tenant/" + tenant + "/v1/" + path,
    b,
    undefined,
    send,
  );
}
test("owner, route and quorum checks precede any host traffic", async () => {
  let calls = 0;
  const send = (async () => {
    calls++;
    return Response.json({});
  }) as unknown as typeof fetch;
  await expect(proxy("runs", {}, send, "two")).rejects.toMatchObject({
    status: 404,
  });
  for (const route of [
    "envs/prod",
    "preview/cancel-fn",
    "apps",
    "runs/%2F",
    "runs/x/../../sync",
  ])
    await expect(proxy(route, {}, send)).rejects.toMatchObject({ status: 404 });
  leased = false;
  try {
    await expect(proxy("runs", {}, send)).rejects.toMatchObject({
      status: 425,
    });
  } finally {
    leased = true;
  }
  expect(calls).toBe(0);
});

const scope = { env: "prod", functionId: "fn" };
function fixture() {
  const file = tmpdir() + "/" + uuid() + ".db";
  const db = new Database(file);
  const source = require("node:fs").readFileSync(
    import.meta.dir + "/../../engine/store.blood",
    "utf8",
  );
  db.exec(source.split('let schema = r#"')[1].split('"#')[0]);
  db.exec(`alter table runs add column origin_parent_id text default '';
 alter table runs add column step_telemetry text default '';
 alter table runs add column throttle_key text default '';
 alter table runs add column throttle_deferred integer default 0;
 insert into functions(id,app_id,slug,name,app_url,updated_at_ms) values('fn','app','fn','Test','https://test',1);
 insert into runs(id,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,ended_at_ms,steps_json)
 values('run','fn','https://test','e','{}','[]','FAILED',42,2,5,'{"first":{"data":1},"edit":{"data":2},"last":{"data":3}}');`);
  return {
    file,
    db,
    run: (path: string, b: object = {}) =>
      localCommand(file, path, b, () => true),
    [Symbol.dispose]() {
      db.close();
      rmSync(file);
    },
  };
}

test("single-use confirmation binds scope and exact run generations even at equal count", async () => {
  using f = fixture();
  const send = (async (_: unknown, init: RequestInit) => {
    const { route, input } = JSON.parse(String(init.body));
    return Response.json(f.run(route, input));
  }) as typeof fetch;
  const path = "bulk/replay-failed";
  await expect(proxy(path, scope, send)).rejects.toMatchObject({ status: 400 });
  const preview = async () =>
    (await (await proxy(path, { ...scope, dryRun: true }, send)).json()) as any;
  const body = { ...scope, ...(await preview()), dryRun: false };
  expect(body.affectedRuns).toBe(1);
  await expect(
    proxy(path, { ...body, env: "dev" }, send),
  ).rejects.toMatchObject({ status: 409 });
  await expect(proxy("bulk/cancel-fn", body, send)).rejects.toMatchObject({
    status: 409,
  });
  f.db.run("update runs set claim_gen=3");
  await expect(proxy(path, body, send)).rejects.toMatchObject({ status: 409 });
  const next = { ...scope, ...(await preview()), dryRun: false };
  expect(await (await proxy(path, next, send)).json()).toEqual({
    status: "replayed",
    count: 1,
  });
  await expect(proxy(path, next, send)).rejects.toMatchObject({ status: 409 });
  const cancel = f.run("preview/cancel-fn", scope);
  expect(f.run("bulk/cancel-fn", { ...scope, ...cancel }).count).toBe(1);
});
test("console event reaches the scoped engine without organization or admin credentials", async () => {
  const id = uuid(),
    admin = service.derive("admin:1:" + tenant);
  const send = (async (url: URL, init: RequestInit) => {
    expect(String(url)).toBe("https://pool.test/console/" + tenant);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer " + admin,
    );
    return consoleRequest(
      new TextEncoder().encode(String(init.body)).buffer,
      { admin, event: "private", slot: 2, epoch: 1, file: "" },
      () => true,
      (async (url: string, opts: RequestInit) => {
        expect(url).toBe("http://10.77.2.2:8288/e/private");
        expect(new Headers(opts.headers).get("x-inngest-env")).toBe("dev");
        expect(new Headers(opts.headers).has("authorization")).toBe(false);
        expect(JSON.parse(String(opts.body))).toEqual({
          id,
          name: "approve",
          data: { yes: true },
        });
        return Response.json(
          { ids: [id] },
          { headers: { "set-cookie": "private" } },
        );
      }) as typeof fetch,
    );
  }) as typeof fetch;
  const result = await proxy(
    "events/send",
    {
      id,
      name: "approve",
      env: "dev",
      data: { yes: true },
      authorization: "ignored",
    },
    send,
  );
  expect(await result.json()).toEqual({ ids: [id] });
  expect(result.headers.has("set-cookie")).toBe(false);
});
test("waiters, throttle and multi-key concurrency diagnostics", () => {
  using f = fixture();
  f.db.run("update runs set status='WAITING',throttle_deferred=1");
  f.db.run(
    "insert into event_waiters values('w','run','step','approve','async.data.yes',88,1)",
  );
  expect(f.run("runs/run/why")).toMatchObject({
    wait: { name: "approve", filter: "async.data.yes" },
    throttleResetMs: 42,
  });
  expect(
    blockers(
      {
        concurrency_json: '[{"limit":3},{"limit":1,"key":"customer"}]',
        concurrency_key: '["","a"]',
      },
      [
        { id: "x", concurrency_key: '["","a"]' },
        { id: "y", concurrency_key: '["","b"]' },
      ],
    ),
  ).toEqual([{ rule: "customer", limit: 1, key: "a", holders: ["x"] }]);
});
test("rewind preserves the prefix, refuses live runs and holds new dispatch until resume", () => {
  using f = fixture();
  f.run("functions/pause", scope);
  f.run("runs/run/step", { stepId: "edit", data: 9, endedAtMs: 5 });
  const r = f.db.query("select * from runs").get() as any;
  expect(JSON.parse(r.steps_json)).toEqual({
    first: { data: 1 },
    edit: { data: 9 },
  });
  expect(r.run_after_ms).toBeGreaterThan(Date.now() + 1e6);
  expect(() => f.run("runs/run/replay", { endedAtMs: 5 })).toThrow();
  f.run("functions/unpause", scope);
  expect(
    (f.db.query("select run_after_ms from runs").get() as any).run_after_ms,
  ).toBeLessThanOrEqual(Date.now());
});
test("browser opens actual SDK events and steps, rejects a swapped identity and reseals edits", async () => {
  const load = (path: string) => import(path);
  const { encryptionMiddleware } = await load("../../sdk/src/encryption.ts");
  const { importSecret, openPayload, sealPayload } = await load(
    "../console/src/lib/payload.ts",
  );
  const key = "42".repeat(32),
    browser = await importSecret(key);
  const hooks = encryptionMiddleware({ key }).init();
  const {
    payloads: [event],
  } = await hooks.onSendEvent().encryptPayloads({
    payloads: [{ name: "a", id: "e", data: { yes: true } }],
  });
  expect(
    await openPayload(browser, event.data, ["event.data", "a", "e"]),
  ).toEqual({ yes: true });
  const codec = hooks.onFunctionRun({
    ctx: { runId: "r" },
    fn: { opts: {}, client: { id: "a" }, id: () => "fn" },
  }).stepCodec;
  const step = await codec.encode("s", 42);
  const aad = ["step.data", "fn", "r", "s"];
  expect(await openPayload(browser, step, aad)).toBe(42);
  await expect(
    openPayload(browser, step, ["step.data", "fn", "other", "s"]),
  ).rejects.toThrow();
  expect(await codec.decode("s", await sealPayload(browser, 9, aad))).toBe(9);
});

// Bun SQLite accepts some trigger syntax that bsqlite cannot reopen. Exercise
// both readers against the same WAL whenever the release binary is available.
const engine =
  process.env.VEIN_DR_ENGINE ?? import.meta.dir + "/../../bin/vein";
test.skipIf(!require("node:fs").existsSync(engine))(
  "Blood accepts pause triggers and wakes on replay and resume",
  async () => {
    const file = tmpdir() + "/" + uuid() + ".db";
    const socket = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const port = socket.port;
    socket.stop();
    const origin = "http://127.0.0.1:" + port;
    const cell = { file, admin: uuid(), event: uuid(), epoch: 1, slot: 1 };
    const p = Bun.spawn(
      [engine, "--db", file, "--port", String(port), "--cell-epoch", "1"],
      {
        env: { VEIN_ADMIN_TOKEN: cell.admin, VEIN_EVENT_KEY: cell.event },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    const send = (async (url: string, opts: RequestInit) =>
      fetch(
        url.replace("http://10.77.1.2:8288", origin),
        opts,
      )) as typeof fetch;
    async function call(route: string, input: object = {}) {
      const r = await consoleRequest(
        new TextEncoder().encode(JSON.stringify({ route, input })).buffer,
        cell,
        () => true,
        send,
      );
      expect(r.status).toBe(200);
      return (await r.json()) as any;
    }
    try {
      for (let i = 0; i < 80; i++) {
        if (
          await fetch(origin + "/healthz")
            .then((r) => r.ok)
            .catch(() => false)
        )
          break;
        await Bun.sleep(50);
      }
      expect(p.exitCode).toBeNull();
      const register = (extra: object = {}) =>
        fetch(origin + "/fn/register", {
          method: "POST",
          headers: {
            authorization: "Bearer " + cell.admin,
            "x-vein-cell-epoch": "1",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            appName: "app",
            url: "http://127.0.0.1:19001",
            functions: [
              {
                id: "fn",
                name: "Test",
                triggers: [{ event: "approve" }],
                ...extra,
              },
            ],
          }),
        });
      expect((await register()).ok).toBe(true);
      await call("functions/pause", scope);
      expect((await register()).ok).toBe(true);
      expect((await register({ debounce: { period: "1s" } })).ok).toBe(false);
      expect((await call("functions")).data[0].paused).toBe(true);
      await call("events/send", {
        name: "approve",
        env: "prod",
        data: { yes: true },
        id: uuid(),
      });
      const {
        data: [r],
      } = await call("runs");
      expect(r.status).toBe("QUEUED");
      const path = "runs/" + r.id;
      expect((await call(path + "/why")).paused).toBe(true);
      const preview = await call("preview/cancel-fn", scope);
      await call("bulk/cancel-fn", { ...preview, ...scope });
      const run = await call(path);
      expect(run.status).toBe("CANCELLED");
      expect((await register()).ok).toBe(true);
      expect(
        (await call(path + "/replay", { endedAtMs: run.endedAtMs }))
          .wakePending,
      ).toBe(false);
      expect((await call("functions/unpause", scope)).wakePending).toBe(false);
      for (let i = 0; i < 40; i++) {
        if ((await call(path)).startedAtMs) return;
        await Bun.sleep(50);
      }
      throw Error("Dispatch stalled");
    } finally {
      p.kill();
      await p.exited;
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(file + suffix, { force: true });
    }
  },
  12000,
);
test("new grouped work invalidates a preview and grouping cannot replace a paused registration", () => {
  using f = fixture();
  f.db.run(
    "update runs set status='BATCHING',batch_count=2,events_json='[1,2]'",
  );
  const before = f.run("preview/cancel-fn", scope);
  f.db.run("update runs set batch_count=3,events_json='[1,2,3]'");
  expect(() => f.run("bulk/cancel-fn", { ...scope, ...before })).toThrow();
  expect(() => f.run("functions/pause", scope)).toThrow();
  f.db.run("update runs set status='COMPLETED'");
  f.run("functions/pause", scope);
  expect(() =>
    f.db.run(
      "insert or replace into functions(id,app_id,slug,name,app_url,updated_at_ms,debounce_json) values('fn','app','fn','Test','https://test',2,'{}')",
    ),
  ).toThrow();
});
test("replay after resync refreshes current concurrency and throttle partitions", () => {
  for (const single of [true, false]) {
    using f = fixture();
    f.db.run(
      `update functions set updated_at_ms=99,concurrency_json='[{"key":"event.data.org","limit":1}]',throttle_json='{"key":"data.user"}'`,
    );
    f.db.run(
      `update runs set event_json='{"data":{"org":"group","user":9007199254740993}}'`,
    );
    if (single) f.run("runs/run/replay", { endedAtMs: 5 });
    else
      f.run("bulk/replay-failed", {
        ...scope,
        ...f.run("preview/replay-failed", scope),
      });
    expect(
      f.db.query("select concurrency_key,throttle_key from runs").get(),
    ).toEqual({ concurrency_key: "group", throttle_key: "k:9007199254740993" });
  }
});

test("failed lease checks roll back changes and nested encrypted waits cannot be patched", () => {
  using f = fixture();
  let checks = 0;
  expect(() =>
    localCommand(
      f.file,
      "runs/run/replay",
      { endedAtMs: 5 },
      () => ++checks === 1,
    ),
  ).toThrow();
  expect(f.db.query("select status from runs").get()).toEqual({
    status: "FAILED",
  });
  f.db.run(
    `update runs set steps_json='{"wait":{"data":{"name":"x","id":"e","data":{"__vein_enc_v1":true}}}}'`,
  );
  expect(() =>
    f.run("runs/run/step", { stepId: "wait", endedAtMs: 5, data: "plaintext" }),
  ).toThrow();
});

test("internal credentials and upstream headers cannot be reflected through the proxy", async () => {
  const leak = (async () =>
    Response.json({
      echo: service.derive("event:1:" + tenant),
    })) as unknown as typeof fetch;
  await expect(proxy("events", {}, leak)).rejects.toMatchObject({
    status: 502,
  });
  const response = await proxy(
    "dlq",
    { status: "RUNNING", query: "a&env=other", admin: "ignored" },
    (async (_: unknown, init: RequestInit) => {
      const { route, input } = JSON.parse(String(init.body));
      expect(route).toBe("dlq");
      expect(input).toEqual({
        limit: "40",
        status: "FAILED",
        query: "a&env=other",
      });
      return Response.json(
        { data: [] },
        { headers: { "set-cookie": "unsafe", "x-vein-cell-epoch": "1" } },
      );
    }) as typeof fetch,
  );
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.has("x-vein-cell-epoch")).toBe(false);
});

test("tenant console enforces live workspace roles, IP policy and actor-bound previews", async () => {
  const db = service.db;
  let code = "";
  const email = "console@example.test";
  const auth = new Auth(db, uuid(), {
    origin: "https://app.vein.run",
    async send(_, __, value) {
      code = value;
    },
  });
  const members = new Teams(auth, teams.bootstrap);
  await auth.handle("/auth/magic", { email }, "");
  const { token, user } = (await (
    await auth.handle("/auth/magic/verify", { email, token: code }, "")
  ).json()) as any;
  await db.query("insert into memberships values('one',$1,'readonly')", [user]);
  const send = (async (_: unknown, init: RequestInit) => {
    const { route } = JSON.parse(String(init.body));
    return Response.json(
      route.startsWith("preview/")
        ? { dryRun: true, affectedRuns: 1, snapshot: "snapshot" }
        : {},
    );
  }) as typeof fetch;
  const call = (path: string, b: object = {}) =>
    tenantProxy(
      service,
      members,
      token,
      "/tenant/" + tenant + "/v1/" + path,
      { org: "one", ...b },
      "127.0.0.1",
      send,
    );
  const denied = (p: Promise<Response>) =>
    expect(p).rejects.toMatchObject({ status: 403 });
  await call("runs");
  await denied(call("runs", { org: "two" }));
  await denied(call("runs/run/replay", { endedAtMs: 5 }));
  await db.query(
    "update memberships set role='developer' where member=$1 and org='one'",
    [user],
  );
  await call("runs/run/replay", { endedAtMs: 5 });
  expect(
    await db.query(
      "select actor from audit_logs where owner='one' and action='console.runs/run/replay.request' and subject=$1",
      [tenant],
    ),
  ).toEqual([{ actor: user }]);
  await denied(call("functions/pause", scope));
  const path = "bulk/cancel-fn";
  await denied(call(path, { ...scope, dryRun: true }));
  await db.query(
    "update memberships set role='admin' where member=$1 and org='one'",
    [user],
  );
  const preview = (await (
    await call(path, { ...scope, dryRun: true })
  ).json()) as any;
  const body = { ...scope, ...preview, dryRun: false };
  await expect(proxy(path, body, send)).rejects.toMatchObject({ status: 409 });
  await call(path, body);
  await db.query("insert into ip_allowlists values('one','192.0.2.0/24')");
  try {
    await denied(call("runs"));
    await denied(proxy("runs", {}, send));
  } finally {
    await db.query("delete from ip_allowlists where org='one'");
  }
  await auth.handle("/auth/logout", {}, token);
  await expect(call("runs")).rejects.toMatchObject({ status: 401 });
});

test("expired and archived environments stop console traffic before host policy refresh", async () => {
  const db = service.db;
  const { tenant: workspace } = await service.provision("one", "workspace", uuid());
  const send = (async () => Response.json({})) as unknown as typeof fetch;
  await db.query(
    `insert into environments(cell,workspace,kind,branch,concurrency,per_minute,revision,expires)
     values($1,$2,'preview','test',1,1,$3,now()-interval '1 minute')`,
    [tenant, workspace, uuid()],
  );
  try {
    await expect(proxy("runs", {}, send)).rejects.toMatchObject({ status: 404 });
    await db.query(
      "update environments set archived=now(),expires=now()+interval '1 day' where cell=$1",
      [tenant],
    );
    await expect(proxy("runs", {}, send)).rejects.toMatchObject({ status: 404 });
  } finally {
    await db.query("delete from environments where cell=$1", [tenant]);
  }
});

test("console log pages enforce ownership and forward scoped filters", async () => {
  let calls = 0;
  const send = (async (_url, init) => {
    calls++;
    expect(JSON.parse(String(init?.body))).toEqual({
      route: "runs/run/logs",
      input: { stepId: "a/b", cursor: "7" },
    });
    return Response.json({ logs: [], total: 0, nextCursor: null, truncated: false });
  }) as typeof fetch;
  const filter = { stepId: "a/b", cursor: "7" };
  await expect(proxy("runs/run/logs", filter, send, "two")).rejects.toBeDefined();
  expect(calls).toBe(0);
  expect((await proxy("runs/run/logs", filter, send)).status).toBe(200);
  expect(calls).toBe(1);
});
