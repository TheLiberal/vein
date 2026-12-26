import { allowed } from "../control-plane/teams";
import { sessionRequest } from "../host-agent/agent";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { local } from "../control-plane/db";
import { Service, uuid } from "../control-plane/service";
import { Environments } from "../control-plane/envs";
import { Sources, transform } from "../control-plane/webhooks";
import {
  ceiling,
  callbacksFinished,
  parkRun,
  unitName,
} from "../host-agent/agent";
import {
  Capacity,
  Limits,
  syncHeaders,
  parkCallback,
} from "../host-agent/egress";
import { digest, verify } from "../route";
let env: Environments, id: string;
const calls: Request[] = [];
const secret = uuid(),
  bypass = uuid();
const mac = (raw: string, algo = "sha256") =>
  createHmac(algo, secret).update(raw).digest("hex");
const request = (body: string, headers: Record<string, string>) =>
  new Request("https://control.test/", { method: "POST", body, headers });
async function denied(fn: () => unknown, status = 401) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(Response);
    expect((e as Response).status).toBe(status);
    return;
  }
  throw Error("unexpected success");
}
beforeAll(async () => {
  const db = await local();
  await db.query("insert into accounts values('one',58000),('two',0)");
  const s = new Service(db, uuid(), uuid(), { iad: "https://pool.test" });
  env = new Environments(s, async (url, options) => {
    calls.push(new Request(url, options));
    return new Response(null, { status: 202 });
  });
  id = (await s.provision("one", "prod", uuid())).tenant;
  await db.query("update tenants set reservation='captured'");
}, 30000);

test("production and staging isolate keys, enforce ownership and reserve once", async () => {
  const p: any = await env.manage("one", { id, kind: "production" });
  expect(p.cell).toBe(id);
  const b = {
    id,
    kind: "staging",
    reserveCents: 2900,
    concurrency: 2,
    perMinute: 3,
  };
  await denied(() => env.manage("two", b), 404);
  await denied(
    () =>
      env.manage("one", { ...b, headers: { "X-Inngest-Signature": "bad" } }),
    400,
  );
  const [a, c]: any = await Promise.all([
    env.manage("one", b),
    env.manage("one", b),
  ]);
  expect(a.cell).toBe(c.cell);
  expect(a.cell).not.toBe(id);
  await env.db.query("update tenants set reservation='captured' where id=$1", [
    a.cell,
  ]);
  const s = env.service;
  expect(s.derive("signing:" + a.cell)).not.toBe(s.derive("signing:" + id));
  const key = await s.changeKey("one", a.cell);
  const hash = await digest(key.key!);
  for (const cell of [id, a.cell])
    expect(
      (await verify(await s.snapshot(cell), cell, s.signer)).keys.includes(
        hash,
      ),
    ).toBe(cell === a.cell);
  await denied(() => env.manage("one", { ...b, id: a.cell }), 404);
});
test("Vercel authenticates raw body, pins bypass to the engine PUT, deduplicates and archives", async () => {
  const { hook }: any = await env.manage("one", {
    id,
    action: "connect",
    provider: "vercel",
    project: "prj_test",
    secret,
    maxNewCells: 1,
    headers: { "x-vercel-protection-bypass": bypass },
  });
  const prepared: any = await env.manage("one", {
    id,
    hook,
    action: "prepare",
    branch: "fix/one",
  });
  const body = JSON.stringify({
    createdAt: Date.now(),
    type: "deployment.succeeded",
    payload: {
      project: { id: "prj_test" },
      target: null,
      deployment: {
        meta: { githubCommitRef: "fix/one" },
        url: "fix.vercel.app",
      },
    },
  });
  const auth = { "x-vercel-signature": mac(body, "sha1") };
  await denied(() => env.deploy(hook, request(body + " ", auth)));
  await env.deploy(hook, request(body, auth));
  const n = calls.length;
  await env.deploy(hook, request(body, auth));
  expect(calls.length).toBe(n);
  const policy: any = (await env.assignments("iad")).find((r) => r.url);
  const cell = policy.tenant,
    call = calls.at(-1)!;
  expect(prepared.cell).toBe(cell);
  expect(prepared.signingKey).toBe(env.service.derive("signing:" + cell));
  const invoke = (url: string) =>
    new Request("https://proxy.test", {
      method: "POST",
      headers: {
        "x-vein-target-url": url + "?fnId=test&stepId=step",
        "x-inngest-signature": "signed",
      },
    });
  expect(syncHeaders(invoke(policy.url), policy)).toEqual({
    "x-vercel-protection-bypass": bypass,
  });
  expect(syncHeaders(invoke(policy.url + "/other"), policy)).toEqual({});
  expect(call.url).toBe("https://pool.test/sync/" + cell);
  expect(call.headers.get("authorization")).toBe(
    "Bearer " + env.service.derive("admin:1:" + cell),
  );
  expect(await call.json()).toEqual({
    url: "https://fix.vercel.app/api/inngest",
  });
  const pull = (url: string) =>
    new Request("https://proxy.test", {
      method: "PUT",
      headers: { "x-vein-target-url": url, "x-vein-pull-sync": "1" },
    });
  expect(syncHeaders(pull(policy.url), policy)).toEqual({
    "x-vercel-protection-bypass": bypass,
  });
  expect(syncHeaders(pull(policy.url + ".evil"), policy)).toEqual({});
  const next = JSON.parse(body);
  next.createdAt += 1000;
  next.payload.deployment.url = "fix-new.vercel.app";
  const updated = JSON.stringify(next);
  await env.deploy(
    hook,
    request(updated, { "x-vercel-signature": mac(updated, "sha1") }),
  );
  const current: any = (await env.assignments("iad")).find(
    (r) => r.tenant === cell,
  );
  expect(current.url).not.toBe(policy.url);
  expect(syncHeaders(invoke(policy.url), current)).toEqual({
    "x-vercel-protection-bypass": bypass,
  });
  expect(syncHeaders(pull(policy.url), current)).toEqual({});
  expect(
    JSON.stringify(await env.manage("one", { id, action: "list" })),
  ).not.toContain(bypass);
  await env.db.query(
    "update environments set expires=now()-interval '1 minute' where cell=$1",
    [cell],
  );
  await env.tick();
  await denied(() => env.service.snapshot(cell), 404);
});
test("GitHub PR and deployment status reject forks, forged signatures and untrusted destinations", async () => {
  const project = "org/repo";
  const { hook }: any = await env.manage("one", {
    id,
    action: "connect",
    provider: "github",
    project,
    secret,
    maxNewCells: 1,
    hostname: "app.test",
  });
  const repo = { full_name: project };
  const pr = {
    repository: repo,
    action: "opened",
    pull_request: {
      number: 4,
      head: { ref: "feature", repo },
      updated_at: new Date(Date.now() - 2000).toISOString(),
    },
  };
  const deliver = (event: any) => {
    const body = JSON.stringify(event);
    return env.deploy(
      hook,
      request(body, { "x-hub-signature-256": "sha256=" + mac(body) }),
    );
  };
  await denied(() => env.deploy(hook, request(JSON.stringify(pr), {})));
  const n = calls.length;
  await deliver({
    ...pr,
    pull_request: { head: { repo: { full_name: "fork" } } },
  });
  expect(calls.length).toBe(n);
  await deliver(pr);
  const dep = {
    repository: repo,
    deployment: {
      ref: "feature",
      production_environment: false,
      environment: "Preview",
    },
    deployment_status: {
      state: "success",
      created_at: new Date().toISOString(),
      environment_url: "https://evil.test",
    },
  };
  await deliver({
    repository: repo,
    deployment: {
      ...dep.deployment,
      created_at: dep.deployment_status.created_at,
    },
  });
  const pending = async () =>
    (
      await env.db.query(
        "select retry_at from environments where workspace=$1 and branch='feature'",
        [id],
      )
    )[0].retry_at;
  expect(await pending()).not.toBeNull();
  await denied(() => deliver(dep), 400);
  dep.deployment_status.environment_url = "https://app.test";
  await deliver(dep);
  expect(calls.length).toBe(n + 3);
  expect(await pending()).toBeNull();
  expect(calls.at(-1)!.url).toBe(calls.at(-2)!.url);
});
test("signed adapters reject mutations, missing signatures and stale timestamps", async () => {
  const t = Math.floor(Date.now() / 1000),
    raw = JSON.stringify({
      type: "Issue",
      action: "create",
      data: { object: { id: 42 } },
      webhookTimestamp: Date.now(),
    });
  const enc = Buffer.from(raw);
  const clerk = createHmac("sha256", secret)
    .update("msg_1." + t + "." + raw)
    .digest("base64");
  const cases: [string, string, Record<string, string>, string][] = [
    [
      "stripe",
      secret,
      { "stripe-signature": "t=" + t + ",v1=" + mac(t + "." + raw) },
      "stripe/Issue",
    ],
    [
      "clerk",
      "whsec_" + Buffer.from(secret).toString("base64"),
      {
        "svix-signature": "v1," + clerk,
        "svix-timestamp": String(t),
        "svix-id": "msg_1",
      },
      "clerk/Issue",
    ],
    ["linear", secret, { "linear-signature": mac(raw) }, "linear/Issue.create"],
    [
      "github",
      secret,
      {
        "x-hub-signature-256": "sha256=" + mac(raw),
        "x-github-event": "forged",
      },
      "github/received",
    ],
    ["hmac", secret, { "x-signature-256": mac(raw) }, "webhook/received"],
  ];
  const sources = new Sources(env);
  const eventKey = await env.service.changeKey("one", id);
  for (const [provider, key, h, name] of cases) {
    const { sourceId }: any = await sources.manage("one", {
      id,
      provider,
      secret: key,
      keyId: eventKey.keyId,
    });
    const before = calls.length;
    await denied(() => sources.receive(sourceId, request(raw + " ", h)));
    expect(calls.length).toBe(before);
    await sources.receive(sourceId, request(raw, h));
    const received = calls.at(-1)!;
    expect(received.url).toBe("https://api.vein.run/e/" + eventKey.key);
    const headers = new Headers(h);
    const event = transform(provider, key, enc, headers);
    expect(event.name).toBe(name);
    expect(await received.json()).toMatchObject(event);
    await sources.manage("one", { id, action: "delete", sourceId });
    await denied(() => sources.receive(sourceId, request(raw, h)), 404);
    expect(event.data).toEqual(
      provider === "stripe"
        ? { id: 42 }
        : ["github", "hmac"].includes(provider)
          ? JSON.parse(raw)
          : JSON.parse(raw).data,
    );
    await denied(() =>
      transform(provider, key, Buffer.from(raw + " "), headers),
    );
    await denied(() => transform(provider, key, enc, new Headers()));
  }
  const old = t - 600;
  await denied(() =>
    transform(
      "stripe",
      secret,
      enc,
      new Headers({
        "stripe-signature": "t=" + old + ",v1=" + mac(old + "." + raw),
      }),
    ),
  );
});
test("sources bind a live key and use stable journal IDs on retries", async () => {
  const sources = new Sources(env),
    key = await env.service.changeKey("one", id);
  const b = {
    id,
    provider: "hmac",
    secret,
    keyId: key.keyId,
    eventName: "order/created",
  };
  await denied(() => sources.manage("two", b), 404);
  await denied(
    () => sources.manage("one", { ...b, eventName: "inngest/run" }),
    400,
  );
  const { sourceId }: any = await sources.manage("one", b);
  const raw = '{"name":"injected","id":"fake"}';
  const send = () =>
    sources.receive(sourceId, request(raw, { "x-signature-256": mac(raw) }));
  await send();
  await send();
  expect(calls.at(-1)!.url).toBe("https://api.vein.run/e/" + key.key);
  const event: any = await calls.at(-1)!.json();
  expect(event).toEqual(await calls.at(-2)!.json());
  expect(event.name).toBe(b.eventName);
  expect(event.id).not.toBe("fake");
  await env.service.changeKey("one", id, key.keyId);
  await denied(send, 404);
});
test("per-cell egress caps bound simultaneous and total requests", async () => {
  expect(ceiling({ concurrency: 5, per_minute: 60 })).toBe(5);
  expect(ceiling({ concurrency: 100, per_minute: 10 })).toBe(10);
  const limits = new Limits(),
    policy = {
      tenant: id,
      url: null,
      headers: {},
      concurrency: 1,
      per_minute: 1,
    };
  const send = async () => new Response();
  const first = limits.run(policy, send);
  expect((await limits.run({ ...policy, per_minute: 3 }, send)).status).toBe(
    429,
  );
  await first;
  let waited = false;
  expect(
    (
      await limits.run(policy, send, async () => {
        waited = true;
        limits.counts.clear();
      })
    ).status,
  ).toBe(200);
  expect(waited).toBe(true);
  expect((await limits.run(policy, send)).status).toBe(429);
  expect((await limits.run({ ...policy, tenant: uuid() }, send)).status).toBe(
    200,
  );
});

test("GitHub routing uses signed resource type, not unsigned event headers", () => {
  for (const [b, name] of [
    [
      { comment: { id: 3 }, issue: { id: 4 }, action: "created" },
      "issue_comment.created",
    ],
    [
      { comment: { id: 3 }, pull_request: { id: 4 }, action: "created" },
      "pull_request_review_comment.created",
    ],
    [
      { comment: { id: 3 }, discussion: { id: 4 }, action: "created" },
      "discussion_comment.created",
    ],
    [{ zen: "hi", hook_id: 1 }, "ping"],
    [{ action: "opened", issue: { id: 123 } }, "issue.opened"],
    [{ action: "opened", pull_request: { id: 456 } }, "pull_request.opened"],
    [{ ref: "refs/heads/main", before: "a", after: "b" }, "push"],
  ] as const) {
    const body = JSON.stringify(b);
    expect(
      transform(
        "github",
        secret,
        Buffer.from(body),
        new Headers({
          "x-hub-signature-256": "sha256=" + mac(body),
          "x-github-event": "push",
        }),
      ).name,
    ).toBe("github/" + name);
  }
});

test("preparation renews live previews, replaces expired cells and fences before freeing capacity", async () => {
  const service = env.service;
  const { tenant } = await service.provision("one", "another", uuid());
  await env.db.query("update tenants set reservation='captured' where id=$1", [
    tenant,
  ]);
  const { hook }: any = await env.manage("one", {
    id: tenant,
    action: "connect",
    provider: "github",
    project: "org/app",
    hostname: "app-{pr}.test",
    secret,
    maxNewCells: 2,
  });
  const prepare = () =>
    env.manage("one", {
      id: tenant,
      action: "prepare",
      hook,
      branch: "review",
    }) as Promise<any>;
  const old = await prepare();
  await env.db.query(
    "update environments set expires=now()+interval '1 minute' where cell=$1",
    [old.cell],
  );
  expect((await prepare()).cell).toBe(old.cell);
  const [row] = await env.db.query(
    "select expires>now()+interval '6 days' renewed from environments where cell=$1",
    [old.cell],
  );
  expect(row.renewed).toBe(true);
  await env.db.query(
    "update environments set expires=now()-interval '1 minute' where cell=$1",
    [old.cell],
  );
  const current = await prepare();
  expect(current.signingKey).not.toBe(old.signingKey);
  let sealed = false;
  const fenced = new Environments(
    new Service(
      env.db,
      service.root,
      service.signer,
      service.hosts,
      254,
      false,
      {
        seal: async () => {
          if (!sealed) throw Error("live");
        },
      } as any,
    ),
    env.send,
  );
  await fenced.tick();
  expect(fenced.draining.has(old.cell)).toBe(true);
  await denied(() => service.changeKey("one", old.cell), 404);
  sealed = true;
  await fenced.tick();
  await denied(() => service.snapshot(old.cell), 404);
  const deliver = async (event: any) => {
    const body = JSON.stringify({
      repository: { full_name: "org/app" },
      ...event,
    });
    await env.deploy(
      hook,
      request(body, { "x-hub-signature-256": "sha256=" + mac(body) }),
    );
  };
  const before = calls.length;
  const deployment = {
    ref: "a".repeat(40),
    production_environment: false,
    environment: "Preview",
    created_at: new Date().toISOString(),
  };
  await deliver({ deployment });
  expect(calls.length).toBe(before);
  await deliver({
    action: "synchronize",
    pull_request: {
      number: 17,
      head: { ref: "review", repo: { full_name: "org/app" } },
      updated_at: new Date(Date.now() - 10000).toISOString(),
    },
  });
  const pending = async () =>
    (
      await env.db.query("select retry_at from environments where cell=$1", [
        current.cell,
      ])
    )[0].retry_at;
  expect(await pending()).not.toBeNull();
  await deliver({
    deployment: { ...deployment, ref: "review" },
    deployment_status: {
      state: "success",
      created_at: new Date().toISOString(),
      environment_url: "https://app-17.test",
    },
  });
  expect(await pending()).toBeNull();
});

test("Vercel auto-creates within budget, ignores production and retries a stale host policy", async () => {
  const { tenant } = await env.service.provision("one", "autocreate", uuid());
  await env.db.query("update tenants set reservation='captured' where id=$1", [
    tenant,
  ]);
  let attempts = 0;
  const client = new Environments(
    env.service,
    async () =>
      new Response(null, {
        status: ++attempts === 1 ? 425 : 200,
      }),
  );
  const { hook }: any = await client.manage("one", {
    id: tenant,
    action: "connect",
    provider: "vercel",
    project: "prj_auto",
    secret,
    maxNewCells: 1,
  });
  const deploy = async (
    branch: string,
    target: string | null = null,
    project = "prj_auto",
    host = "auto.vercel.app",
  ) => {
    const body = JSON.stringify({
      createdAt: Date.now(),
      type: "deployment.succeeded",
      payload: {
        project: { id: project },
        target,
        deployment: { url: host, meta: { githubCommitRef: branch } },
      },
    });
    await client.deploy(
      hook,
      request(body, { "x-vercel-signature": mac(body, "sha1") }),
    );
  };
  await deploy("main", "production");
  await denied(() => deploy("foo", null, "other"), 403);
  await denied(
    () => deploy("foo", null, "prj_auto", "bad.vercel.app.evil.test"),
    400,
  );
  expect(attempts).toBe(0);
  await deploy("auto");
  const [saved] = await client.db.query(
    "select cell,retry_at<now()+interval '10 seconds' soon from environments where workspace=$1",
    [tenant],
  );
  expect(saved.soon).toBe(true);
  await denied(() => deploy("another"), 402);
  await client.db.query(
    "update environments set retry_at=now() where cell=$1",
    [saved.cell],
  );
  await client.sync(saved.cell);
  expect(attempts).toBe(2);
  expect(
    (
      await client.db.query("select retry_at from environments where cell=$1", [
        saved.cell,
      ])
    )[0].retry_at,
  ).toBeNull();
});

const engine =
  process.env.VEIN_DR_ENGINE ?? import.meta.dir + "/../../bin/vein";
test.if(existsSync(engine))(
  "ceiling change drains long callbacks and requeues a backlog without retries",
  async () => {
    const dir = mkdtempSync(tmpdir() + "/env-drain-");
    const file = dir + "/vein.db";
    let parked: Set<string> | undefined;
    let completed = 0;
    let polls = 0,
      started = false,
      finished = false;
    const app = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/lease") {
          polls++;
          return new Response("ok", { headers: { "X-Vein-Cell-Epoch": "1" } });
        }
        if (req.method !== "POST") return new Response("");
        if (parked) {
          const status = parkRun(
            parked,
            req.headers.get("x-inngest-run-id")!,
            2,
          );
          if (status !== 202) return new Response(null, { status });
          return parkCallback(req.signal);
        }
        started = true;
        if (!finished) await Bun.sleep(4200);
        completed++;
        finished = true;
        return Response.json({ done: true });
      },
    });
    const temp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    });
    const port = temp.port!;
    temp.stop(true);
    const origin = "http://127.0.0.1:" + port;
    const launch = (ceiling: number) =>
      Bun.spawn(
        [engine, "--port", String(port), "--db", file, "--cell-epoch", "1"],
        {
          env: {
            PATH: process.env.PATH,
            VEIN_MAX_CONCURRENCY: String(ceiling),
            VEIN_LEASE_URL: String(app.url) + "lease",
            VEIN_LEASE_TTL_MS: "3000",
            VEIN_EXIT_ON_FENCE: "1",
            VEIN_SHUTDOWN_DRAIN_MS: "500",
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
    let child = launch(2);
    async function until(fn: () => boolean | Promise<boolean>) {
      for (let i = 0; i < 200; i++) {
        if (child.exitCode !== null)
          throw Error(await new Response(child.stderr).text());
        if (await fn()) return;
        await Bun.sleep(40);
      }
      throw Error("engine condition timed out");
    }
    try {
      await until(async () =>
        fetch(origin + "/readyz")
          .then((r) => r.ok)
          .catch(() => false),
      );
      for (const [path, method, body] of [
        [
          "/fn/register",
          "PUT",
          {
            appName: "drain",
            url: String(app.url) + "fn",
            functions: [{ id: "long", triggers: [{ event: "test/go" }] }],
          },
        ],
        [
          "/e/test-key",
          "POST",
          Array.from({ length: 12 }, (_, i) => ({
            id: "work-" + i,
            name: "test/go",
            data: { i },
          })),
        ],
      ] as const) {
        const r = await fetch(origin + path, {
          method,
          headers: {
            "content-type": "application/json",
            "x-vein-cell-epoch": "1",
          },
          body: JSON.stringify(body),
        });
        if (!r.ok) throw Error(r.status + " " + (await r.text()));
      }
      await until(() => started);
      const count = polls;
      parked = new Set();
      expect(callbacksFinished(file, parked)).toBe(false);
      await until(() => finished);
      expect(polls).toBeGreaterThan(count);
      await until(() => parked!.size === 2 && callbacksFinished(file, parked!));
      expect(completed).toBeLessThan(12);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      parked = undefined;
      child = launch(1);
      await until(async () =>
        fetch(origin + "/readyz")
          .then((r) => r.ok)
          .catch(() => false),
      );
      const db = new Database(file, { readonly: true });
      try {
        await until(
          () =>
            db.query("select id from runs where status='COMPLETED'").all()
              .length === 12,
        );
        expect(completed).toBe(12);
        expect(db.query("select id from runs where attempt<>0").all()).toEqual(
          [],
        );
      } finally {
        db.close();
      }
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      app.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);

test("slot and host admission budgets include parked callbacks and release on cancellation", async () => {
  const budget = new Capacity(3);
  const controller = new AbortController();
  const release = budget.acquire("a", 1)!;
  const held = parkCallback(controller.signal).finally(release);
  expect(budget.acquire("a", 1)).toBeUndefined();
  const b = budget.acquire("b")!,
    c = budget.acquire("c")!;
  expect(budget.acquire("d")).toBeUndefined();
  controller.abort();
  await held;
  const next = budget.acquire("a", 1);
  expect(next).toBeFunction();
  next!();
  b();
  c();
  const ids = new Set<string>(),
    run = uuid();
  expect(parkRun(ids, "x".repeat(4096), 2)).toBe(400);
  expect(parkRun(ids, run, 2)).toBe(202);
  expect(parkRun(ids, run, 2)).toBe(429);
  expect(parkRun(ids, "vein_12345", 2)).toBe(202);
  expect(parkRun(ids, uuid(), 2)).toBe(429);
  expect(ids.size).toBe(2);
});
test("transient unit names stay stable for a launch and change across same-epoch restarts", () => {
  const cell = { id, epoch: 1, generation: uuid() };
  const name = unitName(cell);
  expect(unitName(cell)).toBe(name);
  cell.generation = uuid();
  expect(unitName(cell)).not.toBe(name);
});

test("only organization owners manage environments and sources, with actor attribution", async () => {
  for (const route of ["/environments", "/sources"]) {
    expect(allowed(route, "owner")).toBe(true);
    for (const role of ["admin", "developer", "readonly"])
      expect(allowed(route, role)).toBe(false);
    expect(allowed(route, "owner", "admin")).toBe(false);
  }
  const actor = uuid();
  await env.manage("one", { id, action: "list" }, actor);
  await new Sources(env).manage("one", { id, action: "list" }, actor);
  expect(
    (
      await env.db.query(
        "select action from audit_logs where actor=$1 order by id",
        [actor],
      )
    ).map((r) => r.action),
  ).toEqual(["environment.list", "source.list"]);
});
test("draining a cell defers new Connect polls", async () => {
  const cell = {
    id,
    epoch: 1,
    version: 1,
    signing: uuid(),
    ingress: uuid(),
    parked: new Set<string>(),
  };
  const req = new Request("https://pool.test/v1/connect/poll/" + id, {
    method: "POST",
    body: "{}",
    headers: {
      authorization: "Bearer " + cell.ingress,
      "x-vein-cell-epoch": "1",
      "x-vein-credential-version": "1",
      "x-vein-signing-digest": await digest(cell.signing),
    },
  });
  const res = await sessionRequest(
    req,
    { upgrade: () => false },
    cell,
    () => true,
    "http://127.0.0.1:1",
  );
  expect(await res?.json()).toEqual({ runs: [], repoll: true });
});
