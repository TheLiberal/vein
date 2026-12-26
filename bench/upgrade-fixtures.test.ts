import { expect, test } from "bun:test";
import { Inngest, serve, StepError } from "../sdk/src/index.js";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("v0.4.2 migration preserves history and resumes pending runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vein-upgrade-"));
  const path = join(dir, "upgrade.db");
  const calls: string[] = [];
  let repeated = 0;
  let requests = 0;
  const sends: string[] = [];
  let fetchUrl = "";
  const fresh: string[] = [];
  const client = new Inngest({ id: "app", isDev: true });
  const job = client.createFunction({ id: "job" }, { event: "start" }, async ({ event, step, runId }) => {
    calls.push(runId);
    const id = event.data.id;
    if (id === "failed" || id === "queued") {
      const saved = id === "failed" ? await step.run("saved", () => -1) : await step.run("prior", () => -1);
      const charge = (branch: string) => step.run("charge", () => {
        fresh.push(id + branch);
        return branch;
      });
      const results = await Promise.all([
        (async () => {
          if (id === "failed") await step.ai.infer("infer", { run: () => false });
          else await step.sleep("delay", "1ms");
          return charge("A");
        })(),
        (async () => {
          await step.run("prep", () => true);
          return charge("B");
        })(),
      ]);
      if (id === "failed") {
        const response = await step.fetch(fetchUrl);
        const literal = await step.run("__vein:fetch:0", () => {
          fresh.push("literal");
          return 91;
        });
        return { id, saved, results, literal, status: response.status };
      }
      return { id, saved, results };
    }
    if (id === "sleeping" || id === "running") {
      // Bun resolves inline data within the microtask queue, before the saved chain.
      const delivered = await Promise.all([
        (async () => {
          await step.fetch("data:text/plain,abc");
          return step.run("deliver", () => ++repeated);
        })(),
        (async () => {
          for (let i = 0; i < 12; i++) await step.run("inline-" + i, () => ++repeated);
          return step.run("deliver", () => {
            fresh.push(id + "-deliver");
            return "B";
          });
        })(),
      ]);
      // A saved "send" first. Register B first, but finish its HTTP request
      // last. Replaying both responses in registration order would resend A.
      const sent = await Promise.all(["B", "A"].map(async branch => {
        if (branch === "B") await step.fetch(fetchUrl + "?slow");
        else if (id === "running") await step.fetch(fetchUrl);
        else for (let i = 0; i < 12; i++) await step.run("prior-" + i, () => ++repeated);
        return step.run("send", () => {
          sends.push(id + branch);
          return branch;
        });
      }));
      // v0.4.2 resumed memoized controls and ordinary steps in registration order.
      const amounts = await Promise.all([
        (async () => {
          await step.sleep("nap", "1d");
          return step.run("charge", () => ++repeated);
        })(),
        (async () => {
          await step.run("prep", () => false);
          return step.run("charge", () => {
            fresh.push(id);
            return 25;
          });
        })(),
        step.run("literal:1", () => ++repeated),
      ]);
      return { id, amounts, sent, delivered };
    }
    if (id === "waiting") {
      const prior = await step.run("prior", () => -1);
      const reserved = await step.run("__vein:fetch:0", () => ++repeated);
      const child = await step.run("child", () => "repeated");
      const check = await step.run("check", () => false);
      const failures = [];
      for (const key of ["bad", "failed", "duplicate", "numeric"]) {
        try {
          await step.run(key, () => "repeated");
        } catch (error) {
          failures.push([(error as Error).message, (error as Error).cause]);
        }
      }
      const wake = await step.waitForEvent("__vein:resume", { event: "wake", timeout: "1d" });
      const [approval] = await Promise.all([
        step.waitForEvent("approved", { event: "approved", timeout: "1d" }),
        (async () => {
          await step.run("prepare", () => true);
          return step.run("request", () => ++requests);
        })(),
      ]);
      let failedStep;
      try {
        await step.invoke("charge", { function: "missing-child", data: {} });
      } catch (error) {
        if (!(error instanceof StepError)) throw error;
        failedStep = error.stepId;
      }
      return { id, failedStep, approved: approval?.data.ok, prior, reserved, child, check, failures, value: wake?.data.value };
    }
    return { id };
  });
  const handler = serve({ client, functions: [job] });
  const app = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/probe") return handler.fetch(req);
      if (new URL(req.url).searchParams.has("slow")) await Bun.sleep(60);
      return new Response("OK");
    },
  });
  fetchUrl = new URL("/probe", app.url).href;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let db: Database | undefined;
  try {
    copyFileSync(join(import.meta.dir, "../tests/fixtures/db/vein-v0.4.2.db"), path);
    db = new Database(path);
    expect(db.query("SELECT status FROM runs ORDER BY id").values().flat())
      .toEqual(["COMPLETED", "FAILED", "QUEUED", "RUNNING", "SLEEPING", "WAITING"]);
    for (const table of ["apps", "functions", "events", "cron_state"]) {
      expect(db.query(`SELECT name FROM pragma_table_info('${table}') WHERE pk>0`).values())
        .toEqual([[table === "cron_state" ? "fn_id" : "id"]]);
    }
    expect(db.query("SELECT name FROM pragma_table_info('runs') WHERE name IN ('claim_gen','replay_count')").all())
      .toEqual([]);
    // Anchor the fixture's live window to this boot while keeping the DB deterministic.
    const windowStart = Date.now();
    db.run("UPDATE throttle_buckets SET window_start_ms=?", [windowStart]);
    const url = new URL("/api/inngest", app.url).href;
    db.run("UPDATE apps SET url=?", [url]);
    db.run("UPDATE functions SET app_url=?", [url]);
    db.run("UPDATE runs SET app_url=?", [url]);
    db.close();
    db = undefined;

    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port;
    await reservation.stop(true);
    const base = `http://127.0.0.1:${port}`;
    proc = Bun.spawn([join(import.meta.dir, "../bin/vein"), "--db", path, "--port", String(port),
      "--poll-ms", "15", "--retention-days", "50000"], { stdout: "pipe", stderr: "pipe" });
    const logs = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    async function until(check: () => boolean | Promise<boolean>) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && proc?.exitCode === null) {
        if (await check()) return;
        await Bun.sleep(30);
      }
      proc?.kill("SIGKILL");
      throw new Error((await logs).join("\n") + JSON.stringify(db?.query("SELECT id,status,error_json FROM runs").all()));
    }
    await until(async () => (await fetch(base + "/health").catch(() => null))?.ok === true);
    expect(proc.exitCode).toBeNull();
    db = new Database(path, { readonly: true });
    db.exec("PRAGMA busy_timeout=1000");
    for (const table of ["apps", "functions", "events", "cron_state"]) {
      expect(db.query(`SELECT name FROM pragma_table_info('${table}') WHERE pk>0 ORDER BY pk`).values().flat())
        .toEqual(table === "cron_state" ? ["env", "fn_id", "cron_expr"] : ["env", "id"]);
      expect(db.query(`SELECT count(*) FROM ${table} WHERE env='prod'`).values())
        .toEqual([[table === "events" ? 6 : 1]]);
    }
    expect(db.query("SELECT env,channel,topic FROM realtime_messages").values()).toEqual([["prod","jobs","done"]]);
    expect(db.query("SELECT fn_id,cron_expr,next_fire_ms FROM cron_state").values()).toEqual([["job","0 0 1 1 *",4102444800000]]);
    expect(db.query("SELECT run_id FROM event_waiters").values()).toEqual([["waiting"]]);
    expect(db.query("SELECT data_json,user_json FROM events WHERE id='ev-queued'").values())
      .toEqual([['{"id":"queued"}', '{}']]);
    expect(db.query("SELECT retries,concurrency_json,throttle_json,rate_limit_json,config_json FROM functions").values())
      .toEqual([[5, '[{"limit":12}]', '{"limit":100,"period":"1h"}', '{"limit":20,"period":"1h"}', '{"id":"job","name":"job"}']]);
    expect(db.query("SELECT count,window_start_ms,expires_at_ms FROM throttle_buckets WHERE bucket_key='rl2:4:prod:3:job:'").values())
      .toEqual([[3, windowStart, windowStart + 3600000]]);
    const replay = await fetch(base + "/v1/runs/replay-failed", { method: "POST", body: "{}" });
    expect(await replay.json()).toMatchObject({ status: "replayed", count: 1 });
    const wake = await fetch(base + "/e/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "wake", data: { value: 42 } }),
    });
    expect(wake.ok).toBe(true);
    await until(() => !!db!.query("SELECT id FROM event_waiters WHERE event_name='approved'").get());
    expect(requests).toBe(1);
    const approval = await fetch(base + "/e/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "approved", data: { ok: true } }),
    });
    expect(approval.ok).toBe(true);
    await until(() => db!.query("SELECT id FROM runs WHERE status='COMPLETED'").all().length === 6);
    expect(repeated).toBe(0);
    expect(sends).toEqual(["runningB"]);
    expect(requests).toBe(1);
    expect(fresh.sort()).toEqual(["failedA", "literal", "queuedA", "queuedB", "running", "running-deliver"]);
    expect([...new Set(calls)].sort()).toEqual(["failed", "queued", "running", "sleeping", "waiting"]);
    expect(db.query("SELECT * FROM event_waiters").all()).toEqual([]);
    const rows = db.query("SELECT id, output_json, error_json FROM runs ORDER BY id").values();
    expect(rows.map(row => row[2])).toEqual(["", "", "", "", "", ""]);
    expect(rows.map(row => JSON.parse(String(row[1])))).toEqual([
      "original",
      { id: "failed", saved: 17, literal: 91, status: 200, results: ["A", "B"] },
      { id: "queued", saved: 42, results: ["A", "B"] },
      { id: "running", amounts: [10, 25, 30], sent: ["B", "A"], delivered: ["A", "B"] },
      { id: "sleeping", amounts: [10, 20, 30], sent: ["B", "A"], delivered: ["A", "B"] },
      { id: "waiting", failedStep: "charge", approved: true, prior: 7, reserved: 33, child: "preserved", check: { error: null }, value: 42,
        failures: [["Step failed", "boom"], ["legacy", { message: "legacy" }], ["Step failed", { code: "DUPLICATE" }], ["404", { message: 404 }]] },
    ]);
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    proc.kill();
    await proc.exited;
    expect((await logs).join("\n")).not.toMatch(/\b(error|failed|panic)\b/i);
  } finally {
    proc?.kill("SIGKILL");
    await proc?.exited;
    db?.close();
    app.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);
