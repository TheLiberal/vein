import { Environments } from "../control-plane/envs";
import { allowed } from "../control-plane/teams";
import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { local } from "../control-plane/db";
import { Service, uuid } from "../control-plane/service";
import { Billing } from "../control-plane/billing";
import {
  Plans,
  seal,
  open,
  price,
  region,
  replica,
} from "../control-plane/plans";
import { Alerts, destination, DeliveryError } from "../control-plane/alerts";
import {
  Slots,
  drained,
  idle,
  sample,
  rolling,
  snapshot,
  copyReplica,
} from "../host-agent/upgrade";
let service: Service, plans: Plans, alerts: Alerts;
beforeAll(async () => {
  const db = await local();
  await db.query(
    "insert into accounts values('free',0),('paid',5800),('sub',0),('auto',0),('other',5800)",
  );
  service = new Service(
    db,
    uuid(),
    uuid(),
    {
      iad: "https://iad.test",
      sin: "https://sin.test",
      fra: "https://fra.test",
    },
    10,
    true,
  );
  plans = new Plans(db);
  alerts = new Alerts(service);
}, 30000);
test("plan quantities, region aliases, one free cell and no phantom release credit", async () => {
  expect(price("pro", 25)).toBe(72500);
  expect(price("enterprise", 254)).toBe(2514600);
  for (const n of [0, 1.5, 26, NaN]) expect(() => price("pro", n)).toThrow();
  expect(() => price("free", 2)).toThrow();
  expect(["us-east", "ap-southeast", "eu-central"].map(region)).toEqual([
    "iad",
    "sin",
    "fra",
  ]);
  expect(() => region("ohio")).toThrow();
  await plans.configure("free", { free: true, hard: 0 });
  const real = new Service(service.db, uuid(), uuid(), service.hosts, 1);
  const op = uuid();
  const { tenant } = await real.provision(
    "free",
    "a",
    op,
    undefined,
    "eu-central",
  );
  expect((await real.provision("free", "a", op, undefined, "fra")).tenant).toBe(
    tenant,
  );
  expect(
    (await new Environments(real).assignments("fra")).find(
      (r) => r.tenant === tenant,
    ),
  ).toMatchObject({ hobby: true, suspended: false });
  await expect(
    real.db.transaction((q) => real.reserve(q, "free", "preview", uuid())),
  ).rejects.toMatchObject({ status: 402 });
  await expect(real.provision("free", "b", uuid())).rejects.toMatchObject({
    status: 402,
  });
  await expect(
    real.provision("other", "full", uuid(), undefined, "fra"),
  ).rejects.toMatchObject({ status: 503 });
  await service.db.query(
    "update tenants set reserved_at=now()-interval '16 minutes' where id=$1",
    [tenant],
  );
  await real.releaseExpired();
  expect(
    (await service.db.query("select balance from accounts where id='free'"))[0]
      .balance,
  ).toBe(0);
});
test("hard cap serializes concurrent admissions and soft cap only emits once", async () => {
  await plans.configure("paid", { soft: 2900, hard: 2900 });
  const result = await Promise.allSettled(
    ["first", "second"].map((n) => service.provision("paid", n, uuid())),
  );
  expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const [{ id }] = await service.db.query(
    "select id from tenants where owner='paid'",
  );
  await alerts.rule("paid", {
    id,
    env: "prod",
    kind: "spend_cap",
    channel: "webhook",
    target: "https://example.com/cap",
  });
  for (let i = 0; i < 2; i++)
    await plans.configure("paid", { soft: 2900, hard: 2900 });
  expect(
    await service.db.query(
      "select id from notifications where kind='spend_cap'",
    ),
  ).toHaveLength(1);
  await expect(plans.configure("paid", { hard: 0 })).rejects.toMatchObject({
    status: 400,
  });
  await alerts.flush(async () => {});
});
test("subscription binds owner, handles renewal grace, refunds, disputes and cancellation", async () => {
  const operation = uuid();
  const session = {
    id: "cs_sub",
    customer: "cus_sub",
    url: "https://checkout.stripe.test",
    client_reference_id: "sub",
    metadata: { vein_operation: operation },
    subscription: "sub_1",
    payment_status: "paid",
    amount_total: 5800,
    currency: "usd",
  };
  const sub = {
    status: "active",
    customer: "cus_sub",
    latest_invoice: { id: "in_1", status: "paid" },
    items: {
      data: [
        {
          quantity: 2,
          current_period_end: Math.floor(Date.now() / 1000) + 3600,
          price: {
            unit_amount: 2900,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
          },
        },
      ],
    },
  };
  let status = "warning_needs_response",
    refunded = false;
  const stripe: any = {
    customers: { create: async () => ({ id: "cus_sub" }) },
    checkout: {
      sessions: {
        create: async (b: any) => {
          expect(b.mode).toBe("subscription");
          return session;
        },
      },
    },
    subscriptions: { retrieve: async () => sub },
    billingPortal: {
      sessions: { create: async ({ customer }: any) => ({ url: customer }) },
    },
    webhooks: {
      constructEventAsync: async (type: string) => ({
        type,
        data: {
          object: {
            payment_intent: "pi_sub",
            currency: "usd",
            status,
            refunded,
          },
        },
      }),
    },
    invoicePayments: {
      list: async () => ({
        data: [
          {
            invoice: {
              id: "in_1",
              parent: { subscription_details: { subscription: "sub_1" } },
            },
          },
        ],
      }),
    },
  };
  await plans.subscribe(stripe, "sub", { tier: "pro", cells: 2, operation });
  expect((await plans.portal(stripe, "sub")).url).toBe("cus_sub");
  await expect(
    plans.reconcile(stripe, { ...session, customer: "wrong" } as any),
  ).rejects.toMatchObject({ status: 400 });
  await plans.reconcile(stripe, session as any);
  const [p] = await service.db.query("select * from plans where owner='sub'");
  for (const status of ["draft", "open"]) {
    sub.latest_invoice.status = status;
    await plans.reconcile(stripe, undefined, "sub_1");
    expect(
      (await service.db.query("select * from plans where owner='sub'"))[0]
        .paid_until,
    ).toEqual(p.paid_until);
  }
  const billing = new Billing(service, stripe, "test");
  await billing.fulfill("charge.refunded", "");
  await billing.fulfill("charge.dispute.created", "");
  status = "warning_closed";
  await billing.fulfill("charge.dispute.closed", "");
  expect(
    await service.db.query(
      "select * from invoice_adjustments where invoice='in_1' and (refunded or disputed)",
    ),
  ).toHaveLength(0);
  status = "needs_response";
  await billing.fulfill("charge.dispute.funds_withdrawn", "");
  await expect(
    service.provision("sub", "paused", uuid()),
  ).rejects.toMatchObject({ status: 402 });
  status = "won";
  await billing.fulfill("charge.dispute.closed", "");
  await billing.fulfill("charge.dispute.created", "");
  await service.provision("sub", "active", uuid());
  refunded = true;
  await billing.fulfill("charge.refunded", "");
  await expect(
    service.provision("sub", "blocked", uuid()),
  ).rejects.toMatchObject({ status: 402 });
  sub.latest_invoice = { id: "in_2", status: "paid" };
  await plans.reconcile(stripe, undefined, "sub_1");
  await service.provision("sub", "again", uuid());
  await expect(service.provision("sub", "extra", uuid())).rejects.toMatchObject(
    { status: 402 },
  );
  sub.status = "canceled";
  await plans.reconcile(stripe, undefined, "sub_1");
  expect(
    (
      await service.db.query("select subscription from plans where owner='sub'")
    )[0].subscription,
  ).toBeNull();
});
test("auto refill recovers declined and ambiguous payments exactly once", async () => {
  let pi: any,
    mode = "decline";
  const stripe: any = {
    customers: {
      create: async () => ({ id: "cus_auto" }),
      retrieve: async () => ({
        invoice_settings: { default_payment_method: "pm_test" },
      }),
    },
    paymentIntents: {
      create: async (b: any) =>
        (pi = { ...b, id: uuid(), status: "requires_confirmation" }),
      retrieve: async () => {
        if (pi.status === "succeeded") throw Error("lost");
        return pi;
      },
      confirm: async () => {
        if (mode === "decline") {
          pi.status = "requires_payment_method";
          return pi;
        }
        pi.status = "succeeded";
        pi.amount_received = 2900;
        throw Error("lost");
      },
      cancel: async () => ({ ...pi, status: "canceled" }),
    },
  };
  await plans.customer(stripe, "auto");
  await plans.configure("auto", { hard: 2900, autoTopup: true });
  await expect(plans.refill(stripe, "auto", uuid())).rejects.toMatchObject({
    status: 402,
  });
  mode = "lost";
  await expect(plans.refill(stripe, "auto", uuid())).rejects.toThrow("lost");
  await expect(
    plans.configure("auto", { hard: 0, autoTopup: true }),
  ).rejects.toMatchObject({ status: 409 });
  await plans.settle(pi);
  await plans.settle(pi);
  expect(
    (await service.db.query("select balance from accounts where id='auto'"))[0]
      .balance,
  ).toBe(2900);
  await service.provision("auto", "one", uuid());
  await expect(plans.refill(stripe, "auto", uuid())).rejects.toMatchObject({
    status: 402,
  });
});
test("signed provider payloads, per-env thresholds, dedupe and isolated OTLP/Prometheus", async () => {
  const { tenant: id } = await service.provision(
    "other",
    "alerts",
    uuid(),
    undefined,
    "sin",
  );
  const targets = {
    slack: "https://hooks.slack.com/services/x",
    discord: "https://discord.com/api/webhooks/demo",
    pagerduty: "a".repeat(32),
    webhook: "https://example.com/failure",
  };
  const keys = new Map();
  for (const [channel, target] of Object.entries(targets)) {
    const r = await alerts.rule("other", {
      id,
      env: "prod",
      kind: "run_failed",
      channel,
      target,
    });
    keys.set(destination(channel, target).hostname, r.signingKey);
  }
  for (const kind of ["dlq", "backup_stale"])
    await alerts.rule("other", {
      id,
      env: "prod",
      kind,
      threshold: 2,
      channel: "webhook",
      target: targets.webhook,
    });
  await service.db.query(
    "update tenants set reserved_at=now()-interval '1 hour' where id=$1",
    [id],
  );
  const b = {
    id,
    epoch: 1,
    operation: uuid(),
    env: "prod",
    runs: 3,
    steps: 5,
    storageBytes: 91,
    egressBytes: 100,
    failed: ["run42"],
    dlq: 2,
  };
  await expect(alerts.report("iad", b)).rejects.toMatchObject({ status: 403 });
  await alerts.report("sin", b);
  await alerts.report("sin", b);
  await alerts.report("sin", { ...b, env: "stage", operation: uuid() });
  const sent: string[] = [];
  const send = async (url: URL, body: string, h: Record<string, string>) => {
    const json = JSON.parse(body);
    const sig = createHmac("sha256", keys.get(url.hostname))
      .update(h["x-vein-timestamp"] + "." + body)
      .digest("hex");
    if (json.event && !json.event.run) {
      sent.push(json.kind);
      return;
    }
    expect(h["x-vein-signature"]).toBe(sig);
    expect(
      json.text ?? json.content ?? json.payload?.summary ?? json.replay,
    ).toContain("/prod/runs/run42?replay=1");
    sent.push(url.hostname);
  };
  await alerts.flush(send);
  await alerts.flush(send);
  expect(sent.sort()).toEqual([...keys.keys(), "backup_stale", "dlq"].sort());
  expect(await (await alerts.metrics("other", id, false)).text()).toContain(
    'vein_runs{tenant="' + id + '",env="prod"} 3',
  );
  expect(await (await alerts.metrics("other", id, true)).json()).toHaveProperty(
    "resourceMetrics.0.scopeMetrics.0.metrics.0.gauge.dataPoints.0.asInt",
    "3",
  );
  await expect(alerts.metrics("paid", id, true)).rejects.toMatchObject({
    status: 404,
  });
  for (const url of [
    "https://127.0.0.1/",
    "http://example.org",
    "https://user@example.com",
    "https://[::1]/",
  ])
    expect(() => destination("webhook", url)).toThrow();
});
test("replica allowlist, tenant-bound ciphertext and checkpointed LTX copy", async () => {
  const target = {
    bucket: "my-bucket",
    endpoint: "https://s3.us-east-1.amazonaws.com",
    region: "us-east-1",
    accessKeyId: uuid().replaceAll("-", ""),
    secretAccessKey: uuid().replaceAll("-", ""),
  };
  const key = service.derive("replicas"),
    cipher = seal(key, "one", replica(target));
  expect(cipher).not.toContain(target.secretAccessKey);
  expect(open(key, "one", cipher)).toEqual(target);
  expect(() => open(key, "two", cipher)).toThrow();
  expect(
    replica({
      ...target,
      region: "auto",
      endpoint: "https://" + "a".repeat(32) + ".r2.cloudflarestorage.com",
    }),
  ).toHaveProperty("region", "auto");
  for (const endpoint of [
    "https://169.254.169.254",
    "https://s3.us-east-1.amazonaws.com.attacker.test",
    "http://s3.us-east-1.amazonaws.com",
  ])
    expect(() => replica({ ...target, endpoint })).toThrow();
  const db = new Database(":memory:");
  let copies = 0;
  const source: any = {
    list: async () => ({
      contents: [
        { key: "one/0000/0000000000000001-0000000000000002.ltx", size: 3 },
      ],
    }),
    file: () => new Blob(["abc"]),
  };
  for (let i = 0; i < 2; i++)
    await copyReplica(
      source,
      {
        write: async () => {
          copies++;
          return 3;
        },
      } as any,
      "one/",
      db,
      "gen",
    );
  expect(copies).toBe(1);
  db.close();
});
test("rolling upgrade drains, checks health, reverts unhealthy target, respects fencing", async () => {
  const log: string[] = [];
  let healthy = true,
    active = true;
  const runtime = {
    active: () => active,
    stop: async () => {
      log.push("stop");
    },
    snapshot: async () => {
      log.push("snapshot");
    },
    start: async (path: string) => {
      log.push(path);
    },
    healthy: async () => {
      log.push("health");
      return healthy || log.includes("old");
    },
  };
  expect(await rolling(runtime, "old", "new")).toBe("new");
  expect(log).toEqual(["stop", "snapshot", "new", "health"]);
  log.length = 0;
  healthy = false;
  expect(await rolling(runtime, "old", "new")).toBe("old");
  expect(log).toEqual([
    "stop",
    "snapshot",
    "new",
    "health",
    "stop",
    "old",
    "health",
  ]);
  active = false;
  await expect(rolling(runtime, "old", "new")).rejects.toThrow("fenced");
  const slots = new Slots(1);
  expect(slots.take("a")).toBe(1);
  slots.release(1, "a");
  expect(slots.take("b")).toBe(1);
  slots.release(1, "a");
  expect(slots.take("c")).toBe(0);
});
test("snapshot includes WAL, idle excludes timers, durable usage retries", async () => {
  const dir = await mkdtemp(tmpdir() + "/vein-usage-"),
    file = dir + "/cell",
    id = uuid();
  const db = new Database(file, { create: true });
  try {
    db.exec(
      "pragma journal_mode=wal; create table runs(id text,env text,status text,steps_json text);create table cron_state(n integer);",
    );
    await sample(file, id, 1, 1, async () => {});
    db.exec("insert into runs values('a','prod','RUNNING','{}')");
    expect(await idle(file)).toBe(false);
    expect(await drained(file, process.getuid!(), new Set())).toBeFalse();
    expect(await drained(file, process.getuid!(), new Set(["a"]))).toBeTrue();
    db.exec(`update runs set status='FAILED',steps_json='{"x":1}'`);
    expect(await idle(file)).toBe(true);
    db.exec("insert into cron_state values(1)");
    expect(await idle(file)).toBe(false);
    let lost: any;
    await expect(
      sample(file, id, 1, 10, async (b) => {
        lost = b;
        throw Error("lost");
      }),
    ).rejects.toThrow("lost");
    expect(lost).toMatchObject({
      runs: 1,
      steps: 1,
      egressBytes: 10,
      failed: ["a"],
    });
    await sample(file, id, 1, 20, async (b) => expect(b).toEqual(lost));
    await snapshot(file, dir + "/snapshot");
    const restored = new Database(dir + "/snapshot", { readonly: true });
    expect(restored.query("select status from runs").get()).toEqual({
      status: "FAILED",
    });
    restored.close();
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("recovery and provisioning share the same regional capacity lock", async () => {
  const single = new Service(
    await local(),
    uuid(),
    uuid(),
    service.hosts,
    1,
    true,
  );
  await single.db.query("insert into accounts values('recovery',5800)");
  const { tenant } = await single.provision(
    "recovery",
    "source",
    uuid(),
    undefined,
    "fra",
  );
  await single.provision("recovery", "occupied", uuid(), undefined, "sin");
  await single.retire(tenant, 1, "sin");
  await single.staged(
    tenant,
    1,
    "sin",
    single.derive("lineage:" + tenant),
    "a".repeat(64),
  );
  await expect(single.promote(tenant, 1, "sin", 1)).rejects.toMatchObject({
    status: 503,
  });
  expect(
    (
      await single.db.query(
        "select epoch from cell_placement where tenant=$1",
        [tenant],
      )
    )[0].epoch,
  ).toBe(1);
});
test("early prepaid partial refund is retried and applied once after Checkout", async () => {
  const owner = "refund",
    operation = uuid();
  await service.db.query("insert into accounts values($1,0)", [owner]);
  await service.db.query(
    "insert into checkout(owner,operation,cents) values($1,$2,2900)",
    [owner, operation],
  );
  const stripe: any = {
    invoicePayments: { list: async () => ({ data: [] }) },
    webhooks: {
      constructEventAsync: async (type: string) => ({
        id: "evt_" + type,
        type,
        data: {
          object: {
            mode: "payment",
            id: "cs_refund",
            payment_status: "paid",
            metadata: { vein_operation: operation },
            client_reference_id: owner,
            payment_intent: "pi_refund",
            currency: "usd",
            amount_total: 2900,
            refunded: false,
            amount_refunded: 100,
          },
        },
      }),
    },
  };
  const billing = new Billing(service, stripe, "test");
  await expect(billing.fulfill("charge.refunded", "")).rejects.toMatchObject({
    status: 503,
  });
  await billing.fulfill("checkout.session.completed", "");
  await billing.fulfill("charge.refunded", "");
  await billing.fulfill("charge.refunded", "");
  expect(
    (
      await service.db.query("select balance from accounts where id=$1", [
        owner,
      ])
    )[0].balance,
  ).toBe(2800);
});
if (process.env.VEIN_DR_ENGINE)
  test("native engine accepts events after sampling and unhealthy upgrade rollback", async () => {
    const bin = process.env.VEIN_DR_ENGINE!;
    const dir = await mkdtemp(tmpdir() + "/vein-roll-"),
      file = dir + "/cell.db",
      id = uuid(),
      event = uuid();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(null, { headers: { "X-Vein-Cell-Epoch": "1" } }),
    });
    const reserve = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const port = String(reserve.port),
      origin = "http://127.0.0.1:" + port;
    reserve.stop(true);
    let proc: Bun.Subprocess | undefined;
    const runtime = {
      active: () => true,
      async start(path: string) {
        proc = Bun.spawn([path, "--prod", "--litestream", "--port", port], {
          stdout: "ignore",
          stderr: "ignore",
          env: {
            PATH: process.env.PATH,
            VEIN_CELL_EPOCH: "1",
            VEIN_EXIT_ON_FENCE: "1",
            VEIN_DB: file,
            VEIN_ADMIN_TOKEN: uuid(),
            VEIN_SIGNING_KEY: uuid(),
            VEIN_EVENT_KEY: event,
            VEIN_LEASE_URL: server.url.origin,
            VEIN_LEASE_TTL_MS: "3000",
          },
        });
      },
      async stop() {
        if (proc) {
          proc.kill("SIGTERM");
          await proc.exited;
          proc = undefined;
        }
      },
      async healthy() {
        for (let i = 0; i < 60 && proc?.exitCode === null; i++) {
          const r = await fetch(origin + "/healthz").catch(() => null);
          if (r?.ok) return true;
          await Bun.sleep(100);
        }
        return false;
      },
      async snapshot() {
        await snapshot(file, dir + "/snapshot");
      },
    };
    try {
      await runtime.start(bin);
      expect(await runtime.healthy()).toBeTrue();
      await sample(file, id, 1, 1, async () => {});
      const push = async () =>
        fetch(origin + "/e/" + event, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-vein-cell-epoch": "1",
          },
          body: JSON.stringify({ name: "test/roll", id: uuid() }),
        });
      expect((await push()).ok).toBeTrue();
      expect(await rolling(runtime, bin, "/usr/bin/false")).toBe(bin);
      expect((await push()).ok).toBeTrue();
      const db = new Database(file, { readonly: true });
      try {
        expect(db.query("select count(*) events from events").get()).toEqual({
          events: 2,
        });
      } finally {
        db.close();
      }
    } finally {
      await runtime.stop();
      server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  }, 25000);
test("fair delivery, capped rules and terminal retry states", async () => {
  const db = await local();
  await db.query("insert into accounts values('alerts',5800)");
  const s = new Service(db, uuid(), uuid(), service.hosts, 2, true),
    a = new Alerts(s);
  const { tenant: noisy } = await s.provision("alerts", "noisy", uuid()),
    { tenant: quiet } = await s.provision("alerts", "quiet", uuid());
  const rule = (id: string, env: string) =>
    a.rule("alerts", {
      id,
      env,
      kind: "run_failed",
      channel: "webhook",
      target: "https://example.com/" + id,
    });
  for (let i = 0; i < 32; i++) await rule(noisy, "env" + i);
  await rule(noisy, "env0");
  await expect(rule(noisy, "extra")).rejects.toMatchObject({ status: 429 });
  await rule(quiet, "env0");
  for (const id of [noisy, quiet])
    await a.report("iad", {
      id,
      epoch: 1,
      operation: uuid(),
      env: "env0",
      runs: 20,
      steps: 0,
      egressBytes: 0,
      storageBytes: 0,
      dlq: 0,
      failed: Array.from(
        { length: id === noisy ? 20 : 1 },
        (_, i) => "run" + i,
      ),
    });
  const sent: string[] = [];
  await a.flush(async (url, body) => {
    sent.push(url.pathname);
    const run = JSON.parse(body).event.run;
    if (url.pathname === "/" + noisy && run === "run0")
      throw new DeliveryError(410);
    if (run === "run1") throw new DeliveryError(999);
  });
  expect(sent).toContain("/" + quiet);
  const lookup = async (run: string) =>
    (
      await db.query(
        "select attempts, retry_at is null done,extract(epoch from retry_at-now())::int delay from notifications where tenant=$1 and occurrence=$2",
        [noisy, run],
      )
    )[0];
  expect(await lookup("run0")).toMatchObject({ attempts: 1, done: true });
  expect((await lookup("run1")).delay).toBeGreaterThan(50);
  await db.query(
    "update notifications set retry_at=now()-interval '1 hour', attempts=5 where tenant=$1 and occurrence='run1'",
    [noisy],
  );
  await a.flush(async (_, body) => {
    if (JSON.parse(body).event.run === "run1") throw Error("temporary");
  });
  expect(await lookup("run1")).toMatchObject({ attempts: 6, done: true });
}, 15000);
test("reject symlinks, hard links and FIFOs before SQLite reads or snapshots", async () => {
  const root = await mkdtemp(tmpdir() + "/vein-path-"),
    file = root + "/cell",
    other = root + "/other";
  try {
    await writeFile(other, "private");
    for (const create of [
      () => symlink(other, file),
      () => link(other, file),
      async () => {
        expect(await Bun.spawn(["mkfifo", file]).exited).toBe(0);
      },
    ]) {
      await create();
      await expect(idle(file)).rejects.toThrow();
      await expect(
        sample(file, uuid(), 1, 0, async () => {}),
      ).rejects.toThrow();
      await expect(snapshot(file, root + "/copy")).rejects.toThrow(
        "unsafe SQLite path",
      );
      await rm(file);
    }
    await writeFile(file, "db");
    await symlink(other, file + "-wal");
    await expect(snapshot(file, root + "/copy")).rejects.toThrow(
      "unsafe SQLite path",
    );
    expect(await Bun.file(other).text()).toBe("private");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

if (process.platform === "linux" && process.getuid?.() === 0)
  test("slot snapshot recreates missing WAL sidecar under cell UID and publishes privately", async () => {
    const { chmod, chown, mkdir, copyFile, stat } =
      await import("node:fs/promises");
    const root = await mkdtemp(tmpdir() + "/vein-slot-");
    const uid = 60001,
      file = root + "/cell/vein.db";
    try {
      await chmod(root, 0o711);
      await mkdir(root + "/cell", { mode: 0o700 });
      await chown(root + "/cell", uid, uid);
      const db = new Database(root + "/source", { create: true });
      try {
        db.exec(
          "pragma journal_mode=wal; create table data(v integer); insert into data values(42)",
        );
        for (const suffix of ["", "-wal"]) {
          await copyFile(root + "/source" + suffix, file + suffix);
          await chown(file + suffix, uid, uid);
        }
      } finally {
        db.close();
      }
      await snapshot(file, root + "/snapshot", uid);
      expect((await stat(file + "-shm")).uid).toBe(uid);
      const out = await stat(root + "/snapshot");
      expect(out.uid).toBe(0);
      expect(out.mode & 0o777).toBe(0o600);
      const restored = new Database(root + "/snapshot", { readonly: true });
      try {
        expect(restored.query("select v from data").get()).toEqual({ v: 42 });
      } finally {
        restored.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("plan, secret and replay routes require owners and metrics use read scopes", () => {
  for (const route of [
    "/plans",
    "/subscribe",
    "/portal",
    "/alerts",
    "/replica",
    "/inspect",
    "/replay",
  ]) {
    expect(allowed(route, "owner")).toBeTrue();
    expect(allowed(route, "admin")).toBeFalse();
    for (const scope of ["admin", "ingest", "mcp", "readonly"])
      expect(allowed(route, "owner", scope)).toBeFalse();
  }
  for (const route of ["/metrics", "/otlp"]) {
    expect(allowed(route, "readonly")).toBeTrue();
    expect(allowed(route, "owner", "readonly")).toBeTrue();
    expect(allowed(route, "owner", "ingest")).toBeFalse();
  }
});
