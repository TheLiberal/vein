import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, Inngest } from "./index.js";

const dir = mkdtempSync(join(tmpdir(), "vein-scheduling-"));
const file = join(dir, "test.db");
const headers = { Authorization: "Bearer audit", "Content-Type": "application/json" };
let baseUrl: string;
let proc: ReturnType<typeof Bun.spawn>;
let client: Inngest;

async function start() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop();
  baseUrl = `http://127.0.0.1:${port}`;
  proc = Bun.spawn([join(import.meta.dir, "../../bin/vein"), "--port", String(port),
    "--db", file, "--shutdown-drain-ms", "100", "--admin-token", "audit", "--event-key", "test"]);
  for (let i = 0; i < 150; i++) {
    if ((await fetch(baseUrl + "/readyz").catch(() => null))?.ok) break;
    await Bun.sleep(20);
  }
  expect((await fetch(baseUrl + "/readyz")).ok).toBe(true);
  client = new Inngest({ id: "sched", baseUrl, eventKey: "test", isDev: true });
}

async function stop() {
  proc?.kill();
  if (proc) await proc.exited;
}

beforeAll(start);
afterAll(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, value: unknown) =>
  fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(value) });
const register = (functions: unknown[], env = "prod") =>
  post("/fn/register", { appName: "sched", url: "connect://", functions, env });
const poll = (limit: number) =>
  post("/v1/connect/poll", { appId: "sched", claimTokens: true, limit });
// Take a fresh read-only snapshot after each engine commit.
const rows = (sql: string, ...args: string[]) => {
  const view = new Database(file, { readonly: true });
  try { return view.query(sql).all(...args); } finally { view.close(); }
};
const total = async () => Number((await (await fetch(baseUrl + "/metrics", { headers })).text())
  .match(/^vein_events_total (\d+)/m)?.[1]);

test("SDK events retain the first batch deadline and use the latest debounce keys", async () => {
  const triggers = [{ event: "go" }];
  expect((await register([
    { id: "batch", triggers, batchEvents: { timeout: "30.5s", maxSize: 10 }, cancel: [{ event: "stop" }] },
    { id: "deb", triggers, debounce: { period: "10m" }, priority: { run: "event.data.n" },
      concurrency: [{ key: "event.id", limit: 1 }], idempotency: "event.id" },
    { id: "guard", triggers: [{ event: "go", expression: "!has(event.data.score) || event.data.score >= 10" }],
      debounce: { period: "1h" } },
    { id: "reverse", triggers: [{ event: "go", expression: "event.data.score > 10 || event.data.n == 2" }],
      debounce: { period: "1h" } },
    { id: "numeric", triggers: [{ event: "go", expression: "event.data.amount >= 10" }],
      debounce: { period: "1h" } },
    { id: "missing", triggers: [{ event: "go", expression: "event.data.tier != 'pro'" }] },
    { id: "conditional", triggers: [{ event: "go", expression: "(event.data.n > 1) ? true : false" }],
      debounce: { period: "1h" } },
    { id: "bad-neq", triggers: [{ event: "go", expression: "true || event.data.x-1 != async.data.x-1" }] },
    { id: "blocked", triggers: [{ event: "go", expression: "true || unsupported()" }] },
  ])).status).toBe(200);
  await client.send({ name: "go", id: "first", data: { n: 1, amount: 20 } });
  await Bun.sleep(15);
  await client.send({ name: "go", id: "second", data: { n: 2, amount: "20" } });
  expect(rows("SELECT batch_count, run_after_ms-created_at_ms AS ms FROM runs WHERE fn_id='batch'"))
    .toEqual([{ batch_count: 2, ms: 30500 }]);
  expect(rows("SELECT priority, concurrency_key, idempotency_key FROM runs WHERE fn_id='deb'"))
    .toEqual([{ priority: 2, concurrency_key: "second", idempotency_key: "second" }]);
  expect(rows("SELECT id FROM runs WHERE fn_id='reverse'")).toHaveLength(1);
  expect(rows("SELECT id FROM runs WHERE fn_id='guard'")).toHaveLength(1);
  expect(rows("SELECT event_id FROM runs WHERE fn_id='numeric'")).toEqual([{ event_id: "first" }]);
  expect(rows("SELECT id FROM runs WHERE fn_id='missing'")).toHaveLength(2);
  expect(rows("SELECT event_id FROM runs WHERE fn_id='conditional'")).toEqual([{ event_id: "second" }]);
  expect(rows("SELECT id FROM runs WHERE fn_id IN ('blocked','bad-neq')")).toHaveLength(0);
  await client.send({ name: "stop", data: {} });
  expect(rows("SELECT id FROM runs WHERE fn_id='batch' AND status='CANCELLED'")).toHaveLength(1);
});

test("typed filters and cancellation preserve distinct IDs", async () => {
  expect((await register([
    { id: "typed", triggers: [{ event: "deploy" }], debounce: { period: "1h" },
      cancel: [{ event: "abort", match: "data.deployId" }] },
    { id: "addition", triggers: [{ event: "deploy", expression: "event.data.deployId + 1 != 43" }] },
    { id: "rounded", triggers: [{ event: "deploy", expression: "9223372036854775808 == 9223372036854775809" }] },
  ])).ok).toBe(true);
  await client.send({ name: "deploy", data: { deployId: 42 } });
  await client.send({ name: "abort", data: { deployId: "42" } });
  const states = () => rows("SELECT fn_id, status FROM runs WHERE fn_id IN ('typed','addition','rounded')");
  expect(states()).toEqual([{ fn_id: "typed", status: "DEBOUNCING" }]);
  await client.send({ name: "abort", data: { deployId: 42 } });
  expect(states()).toEqual([{ fn_id: "typed", status: "CANCELLED" }]);
});

test("debounce ignores redelivered business keys with fresh event IDs", async () => {
  expect((await register([{ id: "business", triggers: [{ event: "update" }],
    debounce: { period: "1h" }, idempotency: "event.data.key" }])).ok).toBe(true);
  await client.send(["a", "b", "a", "b"].map((key, i) => ({
    name: "update", id: `update-${i}`, data: { key },
  })));
  expect(rows("SELECT event_id, idempotency_key FROM runs WHERE fn_id='business'"))
    .toEqual([{ event_id: "update-1", idempotency_key: "b" }]);
});

test("hyphenated grouping keys isolate tenants and batches deduplicate every member", async () => {
  const triggers = [{ event: "group" }];
  const key = "event.data.tenant-id";
  const selector = "has(event.data.tenant-id) ? event.data.tenant-id : 'default'";
  expect((await register([{ id: "invalid", triggers, debounce: { period: "1h", key: "bogus()" } }])).status).toBe(400);
  expect((await register([
    { id: "groups", triggers, batchEvents: { key: selector, maxSize: 2, timeout: "1h" }, idempotency: "event.data.key" },
    { id: "quiet", triggers, debounce: { key, period: "1h" } },
  ], "grouping")).ok).toBe(true);
  const grouping = new Inngest({ id: "sched", baseUrl, env: "grouping", eventKey: "test", isDev: true });
  await grouping.send(["A", "B", "B", "C"].map((key, i) => ({
    name: "group", id: `group-${i}`, data: { key, "tenant-id": i === 3 ? "y" : "x" },
  })));
  expect(rows("SELECT batch_key, batch_count FROM runs WHERE fn_id='groups' ORDER BY batch_key"))
    .toEqual([{ batch_key: "x", batch_count: 2 }, { batch_key: "y", batch_count: 1 }]);
  expect(rows("SELECT debounce_key FROM runs WHERE fn_id='quiet' ORDER BY debounce_key"))
    .toEqual([{ debounce_key: "x" }, { debounce_key: "y" }]);
  for (const [kind, status] of [["batch", "BATCHING"], ["debounce", "DEBOUNCING"]]) {
    const plan = rows(`EXPLAIN QUERY PLAN SELECT id FROM runs WHERE env='grouping' AND fn_id='absent'
      AND ${kind}_key='x' AND status='${status}' AND run_after_ms > 1 LIMIT 1`);
    expect(JSON.stringify(plan)).toContain(`idx_runs_${kind}_window`);
  }
});

test("optional key selectors fall back per tenant and submillisecond quotas stay active", async () => {
  const triggers = [{ event: "small" }];
  const key = "event.data.vip == true ? event.data.account : event.data.tenant";
  expect((await register([
    { id: "selector", triggers, debounce: { key, period: "1h" } },
    { id: "nullable", triggers, debounce: { key: "event.data.org == null ? event.data.tenant : event.data.org", period: "1h" } },
    { id: "negative", triggers, debounce: { key: "!event.data.anonymous ? event.data.tenant : 'anon'", period: "1h" } },
    { id: "bare", triggers, debounce: { key: "event.data.tenant ? event.data.tenant : 'default'", period: "1h" } },
    { id: "tiny", triggers, rateLimit: { key, period: "500us", limit: 1 } },
  ], "small")).ok).toBe(true);
  const small = new Inngest({ id: "sched", baseUrl, env: "small", eventKey: "test", isDev: true });
  await small.send(["one", "two", "one"].map((tenant) => ({ name: "small", data: { tenant } })));
  for (const id of ["selector", "nullable", "negative", "bare"]) {
    expect(rows("SELECT debounce_key FROM runs WHERE fn_id=? ORDER BY debounce_key", id))
      .toEqual([{ debounce_key: "one" }, { debounce_key: "two" }]);
  }
  expect(rows("SELECT id FROM runs WHERE fn_id='tiny'")).toHaveLength(2);
  expect((await fetch(baseUrl + "/v1/envs/small", { method: "DELETE", headers })).ok).toBe(true);
});

test("Connect rejects unsupported concurrency before registering a worker", async () => {
  for (const maxWorkerConcurrency of [0, -1, 1.5, 101, NaN]) {
    await expect(connect({ apps: [{ client, functions: [] }], maxWorkerConcurrency }))
      .rejects.toThrow("maxWorkerConcurrency");
  }
});

test("cron replacement, registration rollback, and malformed duration errors", async () => {
  const cron = (spec: string) => register([{ id: "timer", triggers: [{ cron: spec }] }]);
  expect((await cron("TZ=UTC */5 * * * *")).status).toBe(200);
  expect((await cron("*/7 * * * *")).status).toBe(200);
  expect((await cron("")).status).toBe(400);
  const multi = [{ id: "timer", triggers: [{ cron: "*/5 * * * *" }, { cron: "*/7 * * * *" }] }];
  expect((await register(multi)).ok).toBe(true);
  expect(rows("SELECT cron_expr FROM cron_state ORDER BY cron_expr")).toEqual([{ cron_expr: "*/5 * * * *" }, { cron_expr: "*/7 * * * *" }]);
  expect((await cron("*/7 * * * *")).ok).toBe(true);
  expect((await cron("not-a-cron")).status).toBe(400);
  expect((await cron("TZ=Europe/Warsaw */3 * * * *")).status).toBe(200);
  expect((await cron("*/7 * * * *")).ok).toBe(true);
  const unsupported = await cron("TZ=Mars/Olympus */3 * * * *");
  expect(unsupported.status).toBe(400);
  expect(await unsupported.text()).toContain("cron");
  expect(rows("SELECT cron_expr FROM cron_state")).toEqual([{ cron_expr: "*/7 * * * *" }]);
  expect((await register([{ id: "timer", triggers: [] }])).status).toBe(200);
  expect(rows("SELECT * FROM cron_state")).toHaveLength(0);
  expect((await register([{ id: "optional", triggers: [{ event: "optional" }], idempotency: null,
    debounce: { period: "1h", key: null, timeout: null }, timeouts: { start: null, finish: "10s" } }])).ok).toBe(true);
  await client.send({ name: "optional", data: {} });
  expect(rows("SELECT debounce_key, start_timeout_at_ms, finish_timeout_ms FROM runs WHERE fn_id='optional'"))
    .toEqual([{ debounce_key: "default", start_timeout_at_ms: 0, finish_timeout_ms: 10000 }]);
  expect((await register([{ id: "bad", debounce: { period: "1oops" } }])).status).toBe(400);
});

test("realtime cursors are exclusive and reject malformed input", async () => {
  for (const data of [1, 2]) {
    expect((await post("/v1/realtime/publish", { channel: "feed", topic: "t", data })).ok).toBe(true);
  }
  const get = (query: string) => fetch(baseUrl + "/v1/realtime/messages/feed" + query, { headers });
  const { messages } = await (await get("")).json();
  expect(messages).toHaveLength(2);
  for (const key of ["after", "after_id"]) {
    expect((await (await get(`?${key}=${messages[0].id}`)).json()).messages).toEqual(messages.slice(1));
  }
  expect((await get("?after=-1")).status).toBe(400);
});

test("connect enforces poll bounds and commits sibling steps with offset sleeps", async () => {
  expect((await register([{ id: "worker", triggers: [{ event: "work" }] }])).ok).toBe(true);
  await client.send(Array.from({ length: 101 }, (_, n) => ({ name: "work", data: { n } })));
  for (const limit of [-1, 0]) expect((await poll(limit)).status).toBe(400);
  const { runs } = await (await poll(999999)).json();
  expect(runs).toHaveLength(100);
  const ack = (index: number, duration: string) => post("/v1/connect/ack", {
    runId: runs[index].runId, claimGen: runs[index].claimGen, status: 206,
    body: JSON.stringify([
      { op: "Step", id: "a", data: { ok: true } }, { op: "Step", id: "b", data: 2 },
      { op: "Sleep", id: "nap", opts: { duration } },
    ]),
  });
  const stamp = "2099-01-01T04:30:00.123+04:30";
  expect((await ack(0, stamp)).ok).toBe(true);
  expect((await ack(1, "60000000us500000000ns")).ok).toBe(true);
  expect((await ack(2, "wrong")).ok).toBe(true);
  const read = (i: number) => rows("SELECT * FROM runs WHERE id=?", runs[i].runId)[0] as { run_after_ms: number; steps_json: string; status: string };
  expect(read(0).run_after_ms).toBe(Date.parse(stamp));
  expect(JSON.parse(read(0).steps_json)).toMatchObject({ a: { data: { ok: true } }, b: { data: 2 } });
  expect(read(1).run_after_ms).toBeGreaterThan(Date.now() + 50000);
  expect(read(2).status).toBe("FAILED");
}, 15000);

test("pruning and environment removal preserve the event counter across restart", async () => {
  const env = "preview";
  expect((await register([{ id: "temp", triggers: [{ event: "tmp" }],
    rateLimit: { period: "1h", limit: 5 } }], env)).ok).toBe(true);
  const preview = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await preview.send({ name: "tmp", data: {} });
  expect(rows("SELECT id FROM runs WHERE env='preview'")).toHaveLength(1);
  const before = await total();
  expect(before).toBeGreaterThan(0);
  expect((await fetch(baseUrl + "/v1/envs/preview", { method: "DELETE", headers })).ok).toBe(true);
  expect(rows("SELECT id FROM runs WHERE env='preview'")).toHaveLength(0);
  expect(rows("SELECT * FROM throttle_buckets")).toHaveLength(0);
  expect(await total()).toBe(before);
  expect((await register([{ id: "quota", triggers: [{ event: "quota" }],
    rateLimit: { period: "45d500", limit: 1 } }])).ok).toBe(true);
  expect((await register([{ id: "legacy", triggers: [{ event: "legacy" }],
    batchEvents: { maxSize: 5, timeout: "1h" }, idempotency: "event.data.key" }])).ok).toBe(true);
  await client.send({ name: "legacy", data: { key: "first" } });
  expect((await register([{ id: "stored", triggers: [{ event: "stored" }],
    debounce: { period: "1h", key: "event.data.$tenant" } },
    { id: "numeric-stored", triggers: [{ event: "numeric-stored" }], debounce: { period: "1h" } },
    { id: "invalid-stored", triggers: [{ event: "invalid-stored" }], debounce: { period: "1h" } },
  ])).ok).toBe(true);
  const persisted = await total();
  await stop();
  const writer = new Database(file);
  writer.exec("UPDATE realtime_messages SET created_at_ms=1; UPDATE events SET received_at_ms=1; INSERT INTO throttle_buckets VALUES ('expired',1,1,2)");
  writer.query("UPDATE functions SET debounce_json=? WHERE id='invalid-stored'")
    .run(JSON.stringify({ period: "1h", key: "unsupported()" }));
  writer.query("UPDATE functions SET debounce_json=? WHERE id='numeric-stored'")
    .run(JSON.stringify({ period: "1h", key: 42 }));
  writer.query("UPDATE functions SET triggers_json=? WHERE id='timer'")
    .run(JSON.stringify([{ cron: "0 5 * * *" }, { cron: "0 3 * * *" }]));
  writer.exec(`DROP TABLE cron_state;
    CREATE TABLE cron_state (env TEXT, fn_id TEXT, cron_expr TEXT, next_fire_ms INTEGER, last_fire_ms INTEGER, PRIMARY KEY(env, fn_id));
    INSERT INTO cron_state VALUES ('prod','timer','0 3 * * *',4070908800000,1234)`);
  // Simulate the legacy three-column schema with a live window older than retention.
  writer.exec("DROP TABLE grouped_event_keys; DROP INDEX idx_buckets_expiry; ALTER TABLE throttle_buckets DROP COLUMN expires_at_ms");
  writer.query("INSERT INTO throttle_buckets VALUES ('rl:4:prod:quota:default',1,?)")
    .run(Date.now() - 31 * 86400000);
  for (const suffix of ["a\0b", "a\0c"]) {
    writer.query("INSERT INTO throttle_buckets VALUES (?,1,?)").run("rl:4:prod:quota:" + suffix, Date.now());
  }
  writer.close();
  await start();
  for (let i = 0; i < 100 && rows("SELECT id FROM events").length; i++) await Bun.sleep(20);
  for (const suffix of ["a\0b", "a\0c"]) {
    expect(rows("SELECT count FROM throttle_buckets WHERE bucket_key=?", "rl2:4:prod:5:quota:" + suffix)).toEqual([{ count: 1 }]);
  }
  expect(rows("SELECT bucket_key, expires_at_ms-window_start_ms AS ms FROM throttle_buckets WHERE bucket_key LIKE '%:default'"))
    .toEqual([{ bucket_key: "rl2:4:prod:5:quota:default", ms: 45 * 86400000 + 500 }]);
  for (const table of ["events", "realtime_messages"]) {
    expect(rows(`SELECT * FROM ${table}`)).toHaveLength(0);
  }
  expect(rows("SELECT cron_expr FROM cron_state WHERE next_fire_ms > 0 ORDER BY cron_expr"))
    .toEqual([{ cron_expr: "0 3 * * *" }, { cron_expr: "0 5 * * *" }]);
  expect(rows("SELECT last_fire_ms FROM cron_state WHERE next_fire_ms=4070908800000")).toEqual([{ last_fire_ms: 1234 }]);
  expect(rows("SELECT cron_expr FROM cron_state")).toHaveLength(2);
  expect((await register([{ id: "timer", triggers: [] }])).ok).toBe(true);
  expect(await total()).toBe(persisted);
  expect((await post("/e/test", { name: "invalid-stored", data: {} })).ok).toBe(false);
  expect((await post("/e/test", { name: "numeric-stored", data: {} })).ok).toBe(false);
  expect(await total()).toBe(persisted);
  await client.send(["A", "B"].map(($tenant) => ({ name: "stored", data: { $tenant } })));
  expect(rows("SELECT debounce_key FROM runs WHERE fn_id='stored' ORDER BY debounce_key"))
    .toEqual([{ debounce_key: "A" }, { debounce_key: "B" }]);
  expect(rows("SELECT idem_key FROM grouped_event_keys WHERE fn_id='legacy'")).toEqual([{ idem_key: "first" }]);
  await client.send({ name: "quota", data: {} });
  expect(rows("SELECT id FROM runs WHERE fn_id='quota'")).toHaveLength(0);
  expect(rows("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_buckets_expiry','idx_rt_created','idx_cron_next','idx_runs_start_timeout','idx_runs_ended','idx_waiters_expiry','idx_runs_failed_replay')")).toHaveLength(7);
}, 15000);

test("Connect charges throttle buckets independently by tenant", async () => {
  const env = "connect-quota";
  const plan = rows(`EXPLAIN QUERY PLAN UPDATE runs SET run_after_ms=1, throttle_deferred=0
    WHERE env='connect-quota' AND fn_id='limited' AND throttle_deferred=1
    AND status IN ('QUEUED','SLEEPING') AND run_after_ms>1`);
  expect(JSON.stringify(plan)).toContain("idx_runs_deferred");
  expect((await register([{ id: "limited", triggers: [{ event: "limited" }],
    throttle: { period: "1h", limit: 1, key: "event.data.tenant" } }], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send(["A", "A", "B"].map((tenant) => ({ name: "limited", data: { tenant } })));
  const claim = async () => (await (await post("/v1/connect/poll",
    { env, appId: "sched", claimTokens: true, limit: 10 })).json()).runs;
  expect(await claim()).toHaveLength(2);
  expect(await claim()).toHaveLength(0);
  expect(rows("SELECT count FROM throttle_buckets WHERE bucket_key LIKE 'th2:%:connect-quota:7:limited:%'"))
    .toEqual([{ count: 1 }, { count: 1 }]);
  await Bun.sleep(10);
  expect((await register([{ id: "limited", triggers: [{ event: "limited" }],
    throttle: { period: "1ms", limit: 1, key: "event.data.tenant" } }], env)).ok).toBe(true);
  expect(await claim()).toHaveLength(1);
});

test("null filters fall through while malformed values fail closed", async () => {
  const event = "optional-start";
  const stop = "optional-stop";
  const debounce = { period: "1h" };
  expect((await register([
    { id: "null-expression", triggers: [{ event, expression: null, cron: null }], debounce, cancel: [{ event: stop, match: null }] },
    { id: "null-if", triggers: [{ event, if: null }], debounce, cancel: [{ event: stop, if: null, match: "data.id" }] },
    { id: "fallback", triggers: [{ event, expression: null, if: "false" }], debounce },
    { id: "invalid-expression", triggers: [{ event, expression: 1 }], debounce },
    { id: "invalid-if", triggers: [{ event }], debounce, cancel: [{ event: stop, if: "" }] },
    { id: "invalid-match", triggers: [{ event }], debounce, cancel: [{ event: stop, match: 1 }] },
  ])).ok).toBe(true);
  await client.send({ name: event, data: { id: 1 } });
  const active = () => rows("SELECT fn_id FROM runs WHERE status='DEBOUNCING' AND fn_id IN ('null-expression','null-if','fallback','invalid-expression','invalid-if','invalid-match') ORDER BY fn_id");
  expect(active()).toEqual(["invalid-if", "invalid-match", "null-expression", "null-if"].map(fn_id => ({ fn_id })));
  await client.send({ name: stop, data: { id: 2 } });
  expect(active()).toEqual(["invalid-if", "invalid-match", "null-if"].map(fn_id => ({ fn_id })));
  await client.send({ name: stop, data: { id: 1 } });
  expect(active()).toEqual([{ fn_id: "invalid-if" }, { fn_id: "invalid-match" }]);
});

test("colon-containing function IDs and quota keys stay independent", async () => {
  const env = "colon";
  const quota = { limit: 1, period: "1s500", key: "event.data.key" };
  expect((await register(["sync", "sync:eu"].map(id => ({
    id, triggers: [{ event: id }], rateLimit: quota, throttle: quota,
  })), env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send([{ name: "sync", data: { key: "eu:42" } }, { name: "sync:eu", data: { key: "42" } }]);
  const res = await post("/v1/connect/poll", { env, appId: "sched", claimTokens: true, limit: 10 });
  expect((await res.json()).runs).toHaveLength(2);
  expect(rows("SELECT bucket_key FROM throttle_buckets WHERE bucket_key LIKE '%:5:colon:%' AND expires_at_ms-window_start_ms=1500")).toHaveLength(4);
});

test("SDK preserves empty filters and idempotency expressions for validation", async () => {
  const fn = client.createFunction({ id: "empty" }, { event: "empty", if: "" }, async () => null);
  const config = fn.getConfig(client.id, "connect://");
  expect(config.triggers).toEqual([{ event: "empty", expression: "" }]);
  expect((await register([config])).ok).toBe(true);
  await client.send({ name: "empty", data: {} });
  expect(rows("SELECT id FROM runs WHERE fn_id=?", fn.id(client.id))).toHaveLength(0);
  const invalid = client.createFunction({ id: "invalid-idem", idempotency: "" }, { event: "empty" }, async () => null);
  expect((await register([invalid.getConfig(client.id, "connect://")])).status).toBe(400);
});

test("batchEvents.if bypasses open batches for urgent events and malformed conditions", async () => {
  const env = "batch-if";
  const config = (condition: string) => register([{ id: "index", triggers: [{ event: "doc" }],
    batchEvents: { maxSize: 10, timeout: "1h", if: condition } }], env);
  expect((await config("event.data.priority != 'urgent'")).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send(["normal", "urgent", "normal"].map((priority, i) => ({ id: "doc-" + i, name: "doc", data: { priority } })));
  expect((await config("true || unsupported()")).ok).toBe(true);
  await scoped.send({ name: "doc", id: "doc-3", data: { priority: "normal" } });
  expect(rows("SELECT event_id FROM runs WHERE env='batch-if' AND status='QUEUED' ORDER BY event_id"))
    .toEqual([{ event_id: "doc-1" }, { event_id: "doc-3" }]);
  expect(rows("SELECT batch_count FROM runs WHERE env='batch-if' AND status='BATCHING'")).toEqual([{ batch_count: 2 }]);
});

test("Connect respects shared concurrency across simultaneous cron triggers", async () => {
  const env = "cron-overlap";
  expect((await register([{ id: "overlap", triggers: [{ cron: "0 1 * * *" }, { cron: "0 2 * * *" }],
    concurrency: [{ limit: 10 }, { limit: 1, key: "event.name" }] }], env)).ok).toBe(true);
  await stop();
  const writer = new Database(file);
  writer.exec("UPDATE cron_state SET next_fire_ms=1 WHERE env='cron-overlap'");
  writer.close();
  await start();
  const scheduled = () => rows("SELECT concurrency_key FROM runs WHERE env='cron-overlap'");
  for (let i = 0; i < 100 && scheduled().length < 2; i++) await Bun.sleep(20);
  expect(scheduled()).toEqual(Array(2).fill({ concurrency_key: JSON.stringify(["", "inngest/scheduled.timer"]) }));
  const claim = async () => (await (await post("/v1/connect/poll",
    { env, appId: "sched", claimTokens: true, limit: 10 })).json()).runs;
  expect(await claim()).toHaveLength(1);
  expect(await claim()).toHaveLength(0);
}, 15000);

test("upgrading active cron runs preserves concurrency and singleton exclusion", async () => {
  const env = "cron-upgrade";
  const triggers = [{ cron: "0 1 * * *" }];
  expect((await register([
    { id: "old-batch", timeouts: { start: "10m" }, throttle: { limit: 1, period: "15m" }, triggers: [{ event: "batch-upgrade" }], batchEvents: { maxSize: 10, timeout: "10m" } },
    { id: "shared", triggers, concurrency: [{ limit: 1, key: "event.name" }] },
    { id: "exclusive", triggers, singleton: { mode: "skip" } },
  ], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send([{ name: "batch-upgrade", data: {} }, { name: "batch-upgrade", data: {} }]);
  expect((await register([{ id: "legacy-owner", triggers: [{ event: "start" }],
    debounce: { period: "1h" }, singleton: { mode: "cancel", key: "event.data.owner" },
    cancel: [{ event: "stop", if: "event.data.x-1 == async.data.x-1" }] }], env)).ok).toBe(true);
  await scoped.send({ name: "start", data: { owner: "B", "x-1": "same" } });
  await scoped.send({ name: "stop", data: { "x-1": "same" } });
  expect(rows("SELECT status FROM runs WHERE fn_id='legacy-owner'")).toEqual([{ status: "DEBOUNCING" }]);
  await stop();
  const writer = new Database(file);
  writer.exec(`INSERT INTO runs (id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,parent_run_id,started_at_ms)
    VALUES ('attached','cron-upgrade','exclusive','connect://','invoked','{"name":"inngest/function.invoked"}','[]','SLEEPING',9999999999999,1,'waiting-parent',1)`);
  writer.exec("UPDATE runs SET run_after_ms=created_at_ms+900000 WHERE fn_id='old-batch'");
  writer.exec(`UPDATE runs SET singleton_key='A', debounce_deadline_ms=created_at_ms+300000,
    run_after_ms=created_at_ms+3600000, start_timeout_at_ms=created_at_ms+3660000 WHERE fn_id='legacy-owner'`);
  writer.exec(`DROP TABLE cron_state;
    CREATE TABLE cron_state (env TEXT, fn_id TEXT, cron_expr TEXT, next_fire_ms INTEGER, last_fire_ms INTEGER, PRIMARY KEY(env, fn_id));
    INSERT INTO cron_state VALUES ('cron-upgrade','shared','0 1 * * *',1,0), ('cron-upgrade','exclusive','0 1 * * *',1,0)`);
  for (const id of ["shared", "exclusive"]) {
    const event = JSON.stringify({ id, name: "inngest/scheduled.timer", data: { cron: "0 1 * * *" } });
    writer.query(`INSERT INTO runs (id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms)
      VALUES (?, 'cron-upgrade', ?, 'connect://', ?, ?, ?, 'QUEUED', 1, 1)`).run(id, id, id, event, `[${event}]`);
  }
  writer.query("UPDATE runs SET status='RUNNING', claimed_at_ms=?, started_at_ms=?, claim_gen=1 WHERE env='cron-upgrade' AND fn_id='shared'")
    .run(Date.now(), Date.now());
  for (const id of ["individual", "bulk"]) {
    writer.query(`INSERT INTO runs (id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms)
      SELECT ?,env,fn_id,app_url,?,event_json,events_json,'FAILED',1,1 FROM runs WHERE id='shared'`).run(id, id);
  }
  writer.exec(`INSERT INTO runs (id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms)
    SELECT 'conflict',env,fn_id,app_url,'conflict',event_json,events_json,'FAILED',1,1 FROM runs WHERE id='exclusive'`);
  writer.close();
  await start();
  expect(rows("SELECT batch_count, run_after_ms-created_at_ms AS due, start_timeout_at_ms-created_at_ms AS expires FROM runs WHERE fn_id='old-batch'"))
    .toEqual([{ batch_count: 2, due: 600000, expires: 1200000 }]);
  expect(rows(`SELECT singleton_key, run_after_ms-created_at_ms AS due, start_timeout_at_ms-run_after_ms AS grace
    FROM runs WHERE fn_id='legacy-owner'`)).toEqual([{ singleton_key: "B", due: 300000, grace: 60000 }]);
  for (let i = 0; i < 100 && rows("SELECT fn_id FROM cron_state WHERE env='cron-upgrade' AND next_fire_ms=1").length; i++) await Bun.sleep(20);
  expect(rows("SELECT concurrency_key FROM runs WHERE env='cron-upgrade' AND fn_id='shared' AND status!='FAILED'"))
    .toEqual(Array(2).fill({ concurrency_key: "inngest/scheduled.timer" }));
  expect(rows("SELECT singleton_key FROM runs WHERE env='cron-upgrade' AND fn_id='exclusive' AND status!='FAILED' AND parent_run_id=''"))
    .toEqual([{ singleton_key: "default" }]);
  expect(rows("SELECT singleton_key, status, run_after_ms FROM runs WHERE id='attached'"))
    .toEqual([{ singleton_key: "", status: "SLEEPING", run_after_ms: 9999999999999 }]);
  expect((await register([{ id: "exclusive", triggers, singleton: { mode: "skip" },
    concurrency: [{ limit: 6, key: "event.name" }] }], env)).ok).toBe(true);
  expect(rows("SELECT singleton_key, concurrency_key FROM runs WHERE id='attached'"))
    .toEqual([{ singleton_key: "", concurrency_key: "inngest/function.invoked" }]);
  const claim = async () => (await (await post("/v1/connect/poll",
    { env, appId: "sched", claimTokens: true, limit: 10 })).json()).runs;
  expect(await claim()).toHaveLength(1);
  expect((await post("/v1/runs/conflict/replay", {})).status).toBe(409);
  expect((await (await post("/v1/runs/replay-failed", { env, functionId: "exclusive" })).json()).count).toBe(0);
  expect((await post("/v1/runs/individual/replay", {})).ok).toBe(true);
  expect((await (await post("/v1/runs/replay-failed", { env, functionId: "shared" })).json()).count).toBe(1);
  expect(rows("SELECT concurrency_key FROM runs WHERE id IN ('individual','bulk')"))
    .toEqual(Array(2).fill({ concurrency_key: "inngest/scheduled.timer" }));
  expect(await claim()).toHaveLength(0);
}, 15000);

test("debounce updates singleton ownership when the event changes", async () => {
  const env = "ownership";
  expect((await register([{ id: "owner", triggers: [{ event: "one" }, { event: "two" }],
    debounce: { period: "1h" }, singleton: { mode: "skip", key: "event.name" } }], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send(["one", "two", "two"].map((name, i) => ({ id: "owner-" + i, name, data: {} })));
  expect(rows("SELECT event_id, singleton_key FROM runs WHERE env='ownership'"))
    .toEqual([{ event_id: "owner-1", singleton_key: "two" }]);
});

test("changing selectors refreshes active singleton and concurrency keys", async () => {
  const env = "selectors";
  const config = (key: string) => register([{ id: "move", triggers: [{ event: "go" }],
    singleton: { mode: "cancel", key }, concurrency: [{ limit: 1, key }] }], env);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  expect((await config("event.data.old")).ok).toBe(true);
  await scoped.send({ name: "go", data: { old: "A", new: "B" } });
  expect((await config("event.data.new")).ok).toBe(true);
  await scoped.send({ name: "go", data: { old: "C", new: "A" } });
  expect(rows("SELECT singleton_key, concurrency_key FROM runs WHERE env='selectors' AND status='QUEUED' ORDER BY singleton_key"))
    .toEqual(["A", "B"].map(key => ({ singleton_key: key, concurrency_key: key })));
});

test("longer quota periods do not revive expired charges", async () => {
  const env = "expired-quota";
  const config = (period: string) => register([{ id: "quota-change", triggers: [{ event: "go" }],
    rateLimit: { limit: 1, period }, throttle: { limit: 1, period } }], env);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  const claim = async () => (await (await post("/v1/connect/poll",
    { env, appId: "sched", claimTokens: true, limit: 10 })).json()).runs;
  expect((await config("1ms")).ok).toBe(true);
  await scoped.send({ name: "go", data: {} });
  expect(await claim()).toHaveLength(1);
  await Bun.sleep(10);
  expect((await config("1h")).ok).toBe(true);
  await scoped.send({ name: "go", data: {} });
  expect(await claim()).toHaveLength(1);
});

test("sync dates registration after the manifest handshake", async () => {
  let manifestReady = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      await Bun.sleep(60);
      manifestReady = Date.now();
      return Response.json({ appName: "slow-sync", url: req.url,
        functions: [{ id: "slow-sync-fn", triggers: [{ event: "slow-sync" }], rateLimit: { limit: 1, period: "1h" } }] });
    },
  });
  try {
    expect((await post("/api/v1/apps/sync", { url: server.url.href })).ok).toBe(true);
    const [fn] = rows("SELECT updated_at_ms FROM functions WHERE id='slow-sync-fn'") as { updated_at_ms: number }[];
    expect(fn!.updated_at_ms).toBeGreaterThanOrEqual(manifestReady);
  } finally { server.stop(true); }
});

test("timer and retention probes use partial indexes on a fresh database", () => {
  for (const [index, condition] of [
    ["idx_runs_start_timeout", "status IN ('QUEUED','DEBOUNCING','BATCHING') AND started_at_ms=0 AND start_timeout_at_ms>0 AND start_timeout_at_ms<=1000"],
    ["idx_runs_finish_timeout", "status IN ('QUEUED','RUNNING','SLEEPING','WAITING') AND finish_timeout_ms>0 AND started_at_ms>0 AND (started_at_ms+finish_timeout_ms)<=1000"],
    ["idx_runs_ended", "status IN ('COMPLETED','CANCELLED') AND ended_at_ms>0 AND ended_at_ms<1000"],
  ] as const) {
    const plan = rows(`EXPLAIN QUERY PLAN SELECT 1 FROM runs WHERE ${condition} LIMIT 1`);
    expect(JSON.stringify(plan)).toContain(index);
  }
});

test("Connect requests immediate repoll past a throttled tenant's page", async () => {
  const env = "throttle-page";
  expect((await register([{ id: "paged", triggers: [{ event: "work" }],
    priority: { run: "event.data.p" }, throttle: { period: "1h", limit: 1, key: "event.data.tenant" } }], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  const claim = async () => (await post("/v1/connect/poll",
    { env, appId: "sched", claimTokens: true, limit: 16 })).json();
  const a = { name: "work", data: { tenant: "A", p: 10 } };
  await scoped.send(a);
  expect((await claim()).runs).toHaveLength(1);
  await scoped.send([...Array.from({ length: 96 }, () => ({ ...a })), { name: "work", data: { tenant: "B", p: 0 } }]);
  expect(await claim()).toEqual({ runs: [], repoll: true });
  expect(rows("SELECT COUNT(*) AS n FROM runs WHERE env='throttle-page' AND throttle_deferred=1")).toEqual([{ n: 96 }]);
  expect((await claim()).runs[0].payload.event.data.tenant).toBe("B");
  expect(await claim()).toEqual({ runs: [] });
});

test("bulk replay isolates incompatible legacy selectors", async () => {
  const env = "legacy-replay";
  expect((await register(["invalid-owner", "valid-owner"].map(id =>
    ({ id, triggers: [{ event: "legacy" }] })), env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send({ name: "legacy", data: {} });
  await stop();
  const writer = new Database(file);
  writer.exec("UPDATE runs SET status='FAILED' WHERE env='legacy-replay'");
  writer.query("UPDATE functions SET singleton_json=? WHERE id='invalid-owner'").run(JSON.stringify({ key: "unsupported()" }));
  writer.close();
  await start();
  expect((await (await post("/v1/runs/replay-failed", { env })).json()).count).toBe(1);
  expect(rows("SELECT fn_id, status FROM runs WHERE env='legacy-replay' ORDER BY fn_id")).toEqual([
    { fn_id: "invalid-owner", status: "FAILED" }, { fn_id: "valid-owner", status: "QUEUED" },
  ]);
});

test("invalid legacy throttle cannot displace an active owner on replay", async () => {
  const env = "unsafe-replay";
  expect((await register([{ id: "exclusive-replay", triggers: [{ event: "run" }],
    singleton: { mode: "cancel" } }], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  await scoped.send({ name: "run", id: "previous", data: {} });
  await scoped.send({ name: "run", id: "current", data: {} });
  const [previous] = rows("SELECT id FROM runs WHERE env='unsafe-replay' AND status='CANCELLED'") as { id: string }[];
  await stop();
  const writer = new Database(file);
  writer.query("UPDATE functions SET throttle_json=? WHERE env='unsafe-replay'")
    .run(JSON.stringify({ limit: 1, period: "1h", key: "unsupported()" }));
  writer.close();
  await start();
  expect((await post(`/v1/runs/${previous!.id}/replay`, {})).status).toBe(409);
  expect(rows("SELECT event_id FROM runs WHERE env='unsafe-replay' AND status='QUEUED'")).toEqual([{ event_id: "current" }]);
});

test("debounce uses the latest event's failure notification and retry policy", async () => {
  const env = "failure-policy";
  const failed = "inngest/function.failed";
  expect((await register([{ id: "mixed", retries: 0, triggers: [{ event: failed }, { event: "go" }],
    debounce: { period: "1h" } }], env)).ok).toBe(true);
  const scoped = new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true });
  for (const name of [failed, "go", failed]) {
    await scoped.send({ name, data: {} });
    expect(rows("SELECT is_failure_run, max_attempts FROM runs WHERE env=?", env)).toEqual([
      { is_failure_run: Number(name === failed), max_attempts: name === failed ? 2 : 1 },
    ]);
  }
});

test("boot preserves the start deadline of an overdue legacy batch", async () => {
  const env = "late-upgrade";
  const queued = { id: "legacy-queued", triggers: [{ event: "ordinary" }] };
  expect((await register([{ ...queued, throttle: { limit: 1, period: "1h" } }], env)).ok).toBe(true);
  await new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true }).send({ name: "ordinary", data: {} });
  expect((await register([{ id: "late", triggers: [{ event: "late" }],
    batchEvents: { maxSize: 10, timeout: "10s" }, timeouts: { start: "5s" } }], env)).ok).toBe(true);
  await new Inngest({ id: "sched", baseUrl, env, eventKey: "test", isDev: true }).send({ name: "late", data: {} });
  await stop();
  const writer = new Database(file);
  const now = Date.now();
  writer.query("UPDATE runs SET created_at_ms=?, run_after_ms=?, start_timeout_at_ms=? WHERE env=? AND fn_id='late'")
    .run(now - 25000, now + 9000, now + 14000, env);
  writer.exec(`DROP TABLE cron_state;
    CREATE TABLE cron_state (env TEXT, fn_id TEXT, cron_expr TEXT, next_fire_ms INTEGER, last_fire_ms INTEGER, PRIMARY KEY(env, fn_id))`);
  writer.query("UPDATE functions SET throttle_json=? WHERE id='legacy-queued'").run(JSON.stringify({ limit: 1, period: "1s" }));
  writer.query("UPDATE runs SET run_after_ms=? WHERE fn_id='legacy-queued'").run(now + 3600000);
  writer.close();
  await start();
  expect(rows("SELECT run_after_ms FROM runs WHERE fn_id='legacy-queued' AND run_after_ms<=?", String(Date.now()))).toHaveLength(1);
  expect(rows("SELECT status, run_after_ms, start_timeout_at_ms FROM runs WHERE env=? AND fn_id='late'", env))
    .toEqual([{ status: "BATCHING", run_after_ms: now - 15000, start_timeout_at_ms: now + 14000 }]);
});
