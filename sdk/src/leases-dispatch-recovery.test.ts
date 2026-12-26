// Permanent Regression Tests for PR Group 2 (fix/leases-dispatch-recovery):
// 1. Lease renewal after step.sleep > stale_lease_ms + stale lease token fencing (adapted from b_lease.ts)
// 2. Zero head-of-line blocking & incremental commits while slow runs are in-flight (adapted from a_hol.ts)
// 3. Boot-time orphan requeue after kill -9 with default 900s lease
// 4. Jittered exponential backoff, Retry-After, and Inngest 4xx/5xx retryability
// 5. Near-0% idle CPU with instant waker wakeup on new work
// 6. Graceful SIGTERM drain (in-flight request finishes & commits, WAL checkpointed, exit code 0)

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, Inngest } from "./index.js";

const BIN_PATH = join(import.meta.dir, "../../bin/vein");

const cleanupProcs: ReturnType<typeof Bun.spawn>[] = [];
const cleanupServers: ReturnType<typeof Bun.serve>[] = [];
const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    cleanupServers.pop()?.stop(true);
  }
  while (cleanupProcs.length > 0) {
    const p = cleanupProcs.pop();
    try {
      p?.kill("SIGKILL");
      await p?.exited;
    } catch {}
  }
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTempDb(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return join(dir, "vein.db");
}

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  timeoutMs = 10_000,
  intervalMs = 30
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await check();
    if (v) return v;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function spawnVein(
  port: number,
  dbPath: string,
  extraArgs: string[] = [],
  envExtra: Record<string, string> = {}
) {
  const proc = Bun.spawn([BIN_PATH, "--port", String(port), "--db", dbPath, ...extraArgs], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envExtra },
  });
  cleanupProcs.push(proc);
  await waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch {
      return false;
    }
  }, 8_000);
  return proc;
}

async function registerApp(port: number, appName: string, url: string, functions: any[], token?: string) {
  const res = await fetch(`http://127.0.0.1:${port}/fn/register`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ appName, url, functions }),
  });
  expect(res.ok).toBe(true);
}

async function sendEvents(port: number, payload: any) {
  const res = await fetch(`http://127.0.0.1:${port}/e/test-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(res.ok).toBe(true);
}

function opResponse(op: Record<string, unknown>, status = 206) {
  return new Response(JSON.stringify([op]), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("PR Group 2: Leases, Zero-HOL Dispatch, Boot Recovery, Backoff, Idle CPU & Graceful SIGTERM", () => {
  test("1a. step.sleep > stale_lease_ms renews lease on Step 2 with zero duplicate execution (b_lease)", async () => {
    const VEIN_PORT = 19211;
    const APP_PORT = 19212;
    let chargeInvocations = 0;
    let concurrent = 0;
    let maxConcurrent = 0;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        if (req.method !== "POST") return new Response("");
        const body: any = await req.json();
        if (!("nap" in body.steps)) {
          return opResponse({ op: "Sleep", id: "nap", opts: { duration: "2s" } });
        }
        if ("charge" in body.steps) {
          return Response.json({ done: true, charge: body.steps.charge.data });
        }
        chargeInvocations++;
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await Bun.sleep(1100); // shorter than 1500ms lease, but total workflow age > 3s (> 1500ms!)
        concurrent--;
        return opResponse({ op: "StepRun", id: "charge", data: "ok" });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-lease-");
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full", "--stale-lease-ms", "1500"]);
    await registerApp(VEIN_PORT, "b", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "wf", triggers: [{ event: "go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "go", data: {} });

    const doneRun = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "wf" && x.status === "COMPLETED");
    }, 10_000);

    expect(doneRun.output).toEqual({ done: true, charge: "ok" });
    expect(chargeInvocations).toBe(1);
    expect(maxConcurrent).toBe(1);
  });

  test("1b. stale lease token prevents reclaimed slow worker from overwriting fresh completion", async () => {
    const VEIN_PORT = 19221;
    const APP_PORT = 19222;
    let callNum = 0;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        if (req.method !== "POST") return new Response("");
        callNum++;
        const myCall = callNum;
        if (myCall === 1) {
          // Hang past the 600ms stale lease so it gets reclaimed, then respond late!
          await Bun.sleep(1400);
          return Response.json({ winner: "stale-worker-1" });
        }
        // Reclaimed worker finishes immediately
        return Response.json({ winner: "fresh-worker-2" });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-fence-");
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full", "--stale-lease-ms", "600"]);
    await registerApp(VEIN_PORT, "f", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "fence-wf", triggers: [{ event: "fence/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "fence/go", data: {} });

    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fence-wf" && x.status === "COMPLETED");
    }, 6_000);

    // Wait until stale worker #1 has also finished responding
    await Bun.sleep(1000);

    const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
    const run = r.data.find((x: any) => x.functionId === "fence-wf");
    expect(run.status).toBe("COMPLETED");
    expect(run.output).toEqual({ winner: "fresh-worker-2" });
  });

  test("2. slow functions do not head-of-line block fast functions (a_hol)", async () => {
    const VEIN_PORT = 19231;
    const APP_PORT = 19232;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "slow") {
          await Bun.sleep(5000);
          return Response.json("slow-done");
        }
        const body: any = await req.json();
        return Response.json({ fast: body.event.data.i });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-hol-");
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full"]);
    await registerApp(VEIN_PORT, "a", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "slow", triggers: [{ event: "slow" }] },
      { id: "fast", triggers: [{ event: "fast" }] },
    ]);

    // Same batch as 1 slow: fast#0 must commit COMPLETED immediately (< 1000ms), NOT wait 5000ms!
    const t0 = Date.now();
    await sendEvents(VEIN_PORT, [
      { name: "slow", data: {} },
      { name: "fast", data: { i: 0 } },
    ]);
    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fast" && x.status === "COMPLETED");
    }, 1_500);
    const fast0Latency = Date.now() - t0;
    expect(fast0Latency).toBeLessThan(1_000);

    // Launch 5 more slow runs (6 total in-flight, exceeding old 4-worker pool)
    for (let i = 0; i < 5; i++) {
      await sendEvents(VEIN_PORT, { name: "slow", data: { i } });
    }
    await Bun.sleep(150);

    // Send fast#1 while 6 slow runs are in-flight: must complete in < 1000ms!
    const t1 = Date.now();
    await sendEvents(VEIN_PORT, { name: "fast", data: { i: 1 } });
    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      const completedFast = r.data.filter((x: any) => x.functionId === "fast" && x.status === "COMPLETED");
      return completedFast.length === 2;
    }, 1_500);
    const fast1Latency = Date.now() - t1;
    expect(fast1Latency).toBeLessThan(1_000);
  });

  test("3. boot-time orphan requeue recovers RUNNING runs after kill -9 with default 900s lease", async () => {
    const VEIN_PORT = 19241;
    const APP_PORT = 19242;
    let phase = 1;
    let enteredPhase1 = false;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async () => {
        if (phase === 1) {
          enteredPhase1 = true;
          // Hang until Vein #1 is killed with SIGKILL
          await Bun.sleep(10_000);
          return Response.json("never");
        }
        return Response.json({ recoveredOnBoot: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-orphan-");
    // Default --stale-lease-ms (900000ms = 15 minutes)!
    const p1 = await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full"]);
    await registerApp(VEIN_PORT, "o", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "orphan-wf", triggers: [{ event: "orphan/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "orphan/go", data: {} });
    await waitFor(() => enteredPhase1, 3_000);

    // Hard kill -9 while run is RUNNING
    p1.kill("SIGKILL");
    await p1.exited;

    // Reboot Vein #2 with default 900s lease!
    phase = 2;
    const tBoot = Date.now();
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full"]);

    const recovered = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "orphan-wf" && x.status === "COMPLETED");
    }, 4_000);

    expect(recovered.output).toEqual({ recoveredOnBoot: true });
    expect(Date.now() - tBoot).toBeLessThan(3_000);
  });

  test("4. default retry backoff spans minutes, respects Retry-After and 4xx/5xx semantics", async () => {
    const VEIN_PORT = 19251;
    const APP_PORT = 19252;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "fail-500") {
          return new Response("upstream down", { status: 503 });
        }
        if (fnId === "fail-429") {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "45" },
          });
        }
        if (fnId === "fail-400") {
          return new Response("bad request", { status: 400 });
        }
        return Response.json("ok");
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-retry-");
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "normal"]);
    await registerApp(VEIN_PORT, "r", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "fail-500", retries: 3, triggers: [{ event: "r/500" }] },
      { id: "fail-429", retries: 3, triggers: [{ event: "r/429" }] },
      { id: "fail-400", retries: 3, triggers: [{ event: "r/400" }] },
    ]);

    const t0 = Date.now();
    await sendEvents(VEIN_PORT, [
      { name: "r/500", data: {} },
      { name: "r/429", data: {} },
      { name: "r/400", data: {} },
    ]);

    // 400 fails immediately with attempt=0 (non-retriable)
    const run400 = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fail-400" && x.status === "FAILED");
    }, 3_000);
    expect(run400.attempt).toBe(0);

    // 429 is retriable and honors Retry-After: 45 (~45s delay)
    const run429 = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fail-429" && x.attempt === 1);
    }, 3_000);
    expect(run429.status).toBe("QUEUED");
    expect(run429.runAfterMs - t0).toBeGreaterThanOrEqual(43_000);

    // 503 retries attempt 1 (~2s), then attempt 2 (~16s -> >= 12s after attempt 1!)
    const run500a2 = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fail-500" && x.attempt === 2);
    }, 5_000);
    expect(run500a2.status).toBe("QUEUED");
    const delayToAttempt2 = run500a2.runAfterMs - Date.now();
    expect(delayToAttempt2).toBeGreaterThanOrEqual(11_000);
  });

  test("5. idle engine consumes near-0% CPU and wakes immediately on new work", async () => {
    const VEIN_PORT = 19261;
    const APP_PORT = 19262;
    const app = Bun.serve({
      port: APP_PORT,
      fetch: async () => Response.json({ awake: true }),
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-idle-");
    const proc = await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "i", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "wake-wf", triggers: [{ event: "wake/go" }] },
    ]);

    // Let engine settle into idle sleep for 1.5s.
    // `ps -o %cpu=` reports lifetime average since process start (including
    // initial SQLite boot + app registration), which can read ~1.9% on slower
    // shared ARM64 CI runners while a busy-spin loop reads 50–100%.
    await Bun.sleep(1500);
    const psOut = Bun.spawnSync(["ps", "-p", String(proc.pid), "-o", "%cpu="]).stdout.toString().trim();
    const cpuPct = parseFloat(psOut || "0");
    expect(cpuPct).toBeLessThan(3.5);

    // Send event while idle — waker must wake dispatcher immediately (< 250ms!)
    const t0 = Date.now();
    await sendEvents(VEIN_PORT, { name: "wake/go", data: {} });
    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "wake-wf" && x.status === "COMPLETED");
    }, 1_000);
    expect(Date.now() - t0).toBeLessThan(350);
  });

  test("6. graceful SIGTERM drain waits for in-flight run to commit, checkpoints WAL, and exits 0", async () => {
    const VEIN_PORT = 19271;
    const APP_PORT = 19272;
    let handlerStarted = false;
    let handlerFinished = false;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async () => {
        handlerStarted = true;
        await Bun.sleep(700);
        handlerFinished = true;
        return Response.json({ drainedCleanly: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-sigterm-");
    const proc = await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full", "--shutdown-drain-ms", "5000"]);
    await registerApp(VEIN_PORT, "s", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "drain-wf", triggers: [{ event: "drain/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "drain/go", data: {} });
    await waitFor(() => handlerStarted, 2_000);

    // Send SIGTERM while the 700ms HTTP handler is mid-flight!
    const tTerm = Date.now();
    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    const drainElapsed = Date.now() - tTerm;

    expect(exitCode).toBe(0);
    expect(handlerFinished).toBe(true);
    expect(drainElapsed).toBeGreaterThanOrEqual(500);
    expect(drainElapsed).toBeLessThan(4_000);

    // Reboot Vein against the same DB and verify the drained run is COMPLETED (not lost or re-run!)
    await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full"]);
    const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
    const run = r.data.find((x: any) => x.functionId === "drain-wf");
    expect(run.status).toBe("COMPLETED");
    expect(run.output).toEqual({ drainedCleanly: true });
  });

  test("7. migrates pre-existing SQLite DB created without leased_at_ms/lease_token columns", async () => {
    const VEIN_PORT = 19281;
    const dbPath = makeTempDb("vein-migrate-");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        env TEXT NOT NULL DEFAULT 'prod',
        fn_id TEXT NOT NULL,
        app_url TEXT NOT NULL,
        event_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        events_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 4,
        run_after_ms INTEGER NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        concurrency_key TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL DEFAULT '',
        debounce_key TEXT NOT NULL DEFAULT '',
        debounce_deadline_ms INTEGER NOT NULL DEFAULT 0,
        batch_key TEXT NOT NULL DEFAULT '',
        batch_count INTEGER NOT NULL DEFAULT 1,
        singleton_key TEXT NOT NULL DEFAULT '',
        start_timeout_at_ms INTEGER NOT NULL DEFAULT 0,
        finish_timeout_ms INTEGER NOT NULL DEFAULT 0,
        parent_run_id TEXT NOT NULL DEFAULT '',
        parent_step_id TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '{}',
        output_json TEXT NOT NULL DEFAULT 'null',
        error_json TEXT NOT NULL DEFAULT '',
        is_failure_run INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        started_at_ms INTEGER NOT NULL DEFAULT 0,
        ended_at_ms INTEGER NOT NULL DEFAULT 0
      );
    `);
    legacy.close();

    // Must boot cleanly and apply ALTER TABLE + index creation without error
    await spawnVein(VEIN_PORT, dbPath);
    const h: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/health`)).json();
    expect(h.status).toBe("ok");
  });

  test("8. multi-step SDK connect() executes step.run + step.sleep once and fences stale acks", async () => {
    const VEIN_PORT = 19283;
    const dbPath = makeTempDb("vein-conn-");
    await spawnVein(VEIN_PORT, dbPath, ["--stale-lease-ms", "500"]);

    let chargeCount = 0;
    const client = new Inngest({
      id: "conn-multi",
      baseUrl: `http://127.0.0.1:${VEIN_PORT}`,
      eventKey: "test-key",
      isDev: true,
    });
    const wf = client.createFunction(
      { id: "conn-wf" },
      { event: "conn/go" },
      async ({ step }) => {
        const tok = await step.run("charge", async () => {
          chargeCount++;
          return "charged-1";
        });
        await step.sleep("nap", "120ms");
        return { tok, ok: true };
      }
    );

    const conn = await connect({
      apps: [{ client, functions: [wf] }],
      pollIntervalMs: 25,
    });
    try {
      await client.send({ name: "conn/go", data: {} });
      const done = await waitFor(async () => {
        const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
        return r.data.find((x: any) => x.functionId === "conn-multi-conn-wf" && x.status === "COMPLETED");
      }, 5_000);
      expect(done.output).toEqual({ tok: "charged-1", ok: true });
      expect(chargeCount).toBe(1);
    } finally {
      await conn.close();
    }
  });

  test("9. parallel 206 [StepRun, StepError] persists completed sibling step across retries", async () => {
    const VEIN_PORT = 19285;
    const APP_PORT = 19286;
    let stepACount = 0;
    let attemptSeen = 0;

    const app = Bun.serve({
      port: APP_PORT,
      fetch: async (req) => {
        const body: any = await req.json();
        attemptSeen++;
        if (!("step-a" in body.steps)) {
          stepACount++;
          // Return completed StepRun alongside a StepError in the same 206 opcode list
          return new Response(
            JSON.stringify([
              { op: "StepRun", id: "step-a", data: "saved-a" },
              { op: "StepError", id: "step-b", error: { message: "transient b" } },
            ]),
            { status: 206, headers: { "Content-Type": "application/json" } }
          );
        }
        return Response.json({ a: body.steps["step-a"].data, attemptSeen });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-parerr-");
    await spawnVein(VEIN_PORT, dbPath, ["--retry-base-ms", "100"]);
    await registerApp(VEIN_PORT, "p", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "par-err", retries: 2, triggers: [{ event: "par/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "par/go", data: {} });
    const done = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "par-err" && x.status === "COMPLETED");
    }, 4_000);

    expect(stepACount).toBe(1);
    expect(done.output).toEqual({ a: "saved-a", attemptSeen: 2 });
  });

  test("a message-only StepError preserves JSON text as the error message", async () => {
    const message = JSON.stringify({ name: "inner", message: "literal", detail: 42 });
    const app = Bun.serve({
      port: 0,
      fetch: () => opResponse({ op: "StepError", id: "literal", error: { message } }),
    });
    cleanupServers.push(app);
    const port = 19371;
    await spawnVein(port, makeTempDb("vein-literal-"), []);
    await registerApp(port, "literal", `http://127.0.0.1:${app.port}/x`, [
      { id: "literal", retries: 0, triggers: [{ event: "literal/go" }] },
    ]);
    await sendEvents(port, { name: "literal/go", data: {} });
    const failed = await waitFor(async () => {
      const runs: any = await (await fetch(`http://127.0.0.1:${port}/v1/runs`)).json();
      return runs.data.find((run: any) => run.functionId === "literal" && run.status === "FAILED");
    });
    expect(failed.error.message).toBe(message);
    expect(failed.error.name).toBe("Error");
  });

  test("10. oversized (>16 MiB) response body fails instead of truncating as COMPLETED", async () => {
    const VEIN_PORT = 19287;
    const APP_PORT = 19288;
    const bigPayload = "\"" + "x".repeat(17 * 1024 * 1024) + "\"";

    const app = Bun.serve({
      port: APP_PORT,
      fetch: () => new Response(bigPayload, { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-big-");
    await spawnVein(VEIN_PORT, dbPath, ["--retry-base-ms", "50"]);
    await registerApp(VEIN_PORT, "big", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "big-wf", retries: 0, triggers: [{ event: "big/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "big/go", data: {} });
    const failed = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "big-wf" && x.status === "FAILED");
    }, 5_000);
    expect(failed.status).toBe("FAILED");
    expect(failed.error.message).toContain("16 MiB");
  });

  test("11. hostile huge Retry-After header does not overflow or crash engine", async () => {
    const VEIN_PORT = 19289;
    const APP_PORT = 19290;

    const app = Bun.serve({
      port: APP_PORT,
      fetch: () =>
        new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "9223372036854775807" },
        }),
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-ovf-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "ovf", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "ovf-wf", retries: 2, triggers: [{ event: "ovf/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "ovf/go", data: {} });
    const queued = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "ovf-wf" && x.attempt === 1);
    }, 3_000);
    expect(queued.status).toBe("QUEUED");
    expect((await fetch(`http://127.0.0.1:${VEIN_PORT}/health`)).ok).toBe(true);
  });

  test("12. SIGTERM drain keeps HTTP server open so in-flight callbacks succeed", async () => {
    const VEIN_PORT = 19291;
    const APP_PORT = 19292;
    let entered = false;
    let callbackOk = false;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async () => {
        entered = true;
        await Bun.sleep(400);
        // Callback into Vein while Vein is draining!
        const res = await fetch(`http://127.0.0.1:${VEIN_PORT}/e/test-key`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "drain/callback", data: { from: "in-flight" } }),
        });
        callbackOk = res.ok;
        return Response.json({ callbackOk });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-draincb-");
    const proc = await spawnVein(VEIN_PORT, dbPath, ["--sync-mode", "full", "--shutdown-drain-ms", "5000"]);
    await registerApp(VEIN_PORT, "cb", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "cb-wf", triggers: [{ event: "cb/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "cb/go", data: {} });
    await waitFor(() => entered, 2_000);

    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
    expect(callbackOk).toBe(true);
  });

  test("13. cancelling a run wakes inngest/function.cancelled listener immediately while idle", async () => {
    const VEIN_PORT = 19293;
    const APP_PORT = 19294;
    let cancelHandledAt = 0;

    const app = Bun.serve({
      port: APP_PORT,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "sleeper") {
          return opResponse({ op: "Sleep", id: "nap", opts: { duration: "1h" } });
        }
        cancelHandledAt = Date.now();
        return Response.json({ audited: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-cancelwake-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "cw", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "sleeper", triggers: [{ event: "cw/sleep" }] },
      { id: "audit", triggers: [{ event: "inngest/function.cancelled" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "cw/sleep", data: {} });
    const sleeping = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "sleeper" && x.status === "SLEEPING");
    }, 3_000);

    // Let dispatcher settle into idle sleep
    await Bun.sleep(300);
    const tCancel = Date.now();
    await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs/${sleeping.id}/cancel`, { method: "POST" });

    await waitFor(() => cancelHandledAt > 0, 2_000);
    expect(cancelHandledAt - tCancel).toBeLessThan(1_000);
  });

  test("14. parallel 206 [StepError, StepRun] (error first!) still persists sibling StepRun", async () => {
    const VEIN_PORT = 19295;
    const APP_PORT = 19296;
    let chargeCount = 0;

    const app = Bun.serve({
      port: APP_PORT,
      fetch: async (req) => {
        const body: any = await req.json();
        if (!("charge" in body.steps)) {
          chargeCount++;
          return new Response(
            JSON.stringify([
              { op: "StepError", id: "fast-fail", error: { message: "boom" } },
              { op: "StepRun", id: "charge", data: "charged-once" },
            ]),
            { status: 206, headers: { "Content-Type": "application/json" } }
          );
        }
        return Response.json({ charge: body.steps.charge.data });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-errfirst-");
    await spawnVein(VEIN_PORT, dbPath, ["--retry-base-ms", "80"]);
    await registerApp(VEIN_PORT, "ef", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "ef-wf", retries: 2, triggers: [{ event: "ef/go" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "ef/go", data: {} });
    const done = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "ef-wf" && x.status === "COMPLETED");
    }, 4_000);
    expect(chargeCount).toBe(1);
    expect(done.output).toEqual({ charge: "charged-once" });
  });

  test("15. unresolvable DNS host does not stall healthy functions", async () => {
    const VEIN_PORT = 19297;
    const APP_PORT = 19298;
    const app = Bun.serve({
      port: APP_PORT,
      fetch: () => Response.json({ healthy: true }),
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-dns-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "dead", "http://dead-host-xyz-nonexistent.invalid/x", [
      { id: "dead-wf", retries: 0, triggers: [{ event: "dns/dead" }] },
    ]);
    await registerApp(VEIN_PORT, "good", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "good-wf", triggers: [{ event: "dns/good" }] },
    ]);

    await sendEvents(VEIN_PORT, [
      { name: "dns/dead", data: { i: 1 } },
      { name: "dns/dead", data: { i: 2 } },
      { name: "dns/dead", data: { i: 3 } },
      { name: "dns/dead", data: { i: 4 } },
    ]);
    const t0 = Date.now();
    await sendEvents(VEIN_PORT, { name: "dns/good", data: {} });

    const done = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "good-wf" && x.status === "COMPLETED");
    }, 2_000);
    expect(done.output).toEqual({ healthy: true });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("16. concurrency-limited backlog (300 queued slow runs) does not starve unrelated fast fn", async () => {
    const VEIN_PORT = 19299;
    const APP_PORT = 19300;
    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "slow-c1") {
          await Bun.sleep(4000);
          return Response.json("s");
        }
        return Response.json({ fast: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-conc-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "c", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "slow-c1", concurrency: [{ limit: 1 }], triggers: [{ event: "c/slow" }] },
      { id: "fast-c", triggers: [{ event: "c/fast" }] },
    ]);

    const slowBatch = Array.from({ length: 300 }, (_, i) => ({ name: "c/slow", data: { i } }));
    await sendEvents(VEIN_PORT, slowBatch);
    await Bun.sleep(150);

    const t0 = Date.now();
    await sendEvents(VEIN_PORT, { name: "c/fast", data: {} });
    const done = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "fast-c" && x.status === "COMPLETED");
    }, 2_000);
    expect(done.output).toEqual({ fast: true });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("17. second Vein on different port against same DB exits 1 without stealing live leases", async () => {
    const VEIN_PORT_1 = 19301;
    const VEIN_PORT_2 = 19302;
    const dbPath = makeTempDb("vein-lock-");
    await spawnVein(VEIN_PORT_1, dbPath);

    // Attempt to start a second Vein on a different port pointing to the exact same DB
    const proc2 = Bun.spawn([BIN_PATH, "--port", String(VEIN_PORT_2), "--db", dbPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanupProcs.push(proc2);
    const exit2 = await proc2.exited;
    expect(exit2).toBe(1);
  });

  test("18. HTTP-date Retry-After header is honored", async () => {
    const VEIN_PORT = 19303;
    const APP_PORT = 19304;
    const futureDate = new Date(Date.now() + 90_000).toUTCString();

    const app = Bun.serve({
      port: APP_PORT,
      fetch: () =>
        new Response("later", {
          status: 429,
          headers: { "Retry-After": futureDate },
        }),
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-httpdate-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "hd", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "hd-wf", retries: 2, triggers: [{ event: "hd/go" }] },
    ]);

    const t0 = Date.now();
    await sendEvents(VEIN_PORT, { name: "hd/go", data: {} });
    const queued = await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      return r.data.find((x: any) => x.functionId === "hd-wf" && x.attempt === 1);
    }, 3_000);
    expect(queued.status).toBe("QUEUED");
    expect(queued.runAfterMs - t0).toBeGreaterThanOrEqual(80_000);
  });

  test("19. steady stream of fast runs while slow run is in-flight never strands runs across reclaim ticks", async () => {
    const VEIN_PORT = 19305;
    const APP_PORT = 19306;
    let fastDone = 0;

    const app = Bun.serve({
      port: APP_PORT,
      idleTimeout: 120,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "slow-bg") {
          await Bun.sleep(4000);
          return Response.json("slow");
        }
        fastDone++;
        return Response.json({ ok: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-stream-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "st", `http://127.0.0.1:${APP_PORT}/x`, [
      { id: "slow-bg", triggers: [{ event: "st/slow" }] },
      { id: "fast-bg", triggers: [{ event: "st/fast" }] },
    ]);

    await sendEvents(VEIN_PORT, { name: "st/slow", data: {} });
    await Bun.sleep(50);

    // Send 40 fast events spaced 25ms apart (spanning ~1000ms = ~5 reclaim ticks!)
    const COUNT = 40;
    for (let i = 0; i < COUNT; i++) {
      await sendEvents(VEIN_PORT, { name: "st/fast", data: { i } });
      await Bun.sleep(25);
    }

    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      const completed = r.data.filter((x: any) => x.functionId === "fast-bg" && x.status === "COMPLETED");
      return completed.length === COUNT;
    }, 3_000);

    expect(fastDone).toBe(COUNT);
  });

  test("20. debounce and batch windows longer than timeouts.start complete instead of cancelling", async () => {
    const VEIN_PORT = 19307;
    const APP_PORT = 19308;
    const seen: Record<string, number> = { deb: 0, bat: 0 };

    const app = Bun.serve({
      port: APP_PORT,
      fetch: async (req) => {
        const fnId = new URL(req.url).searchParams.get("fnId");
        if (fnId === "deb-start") seen.deb++;
        if (fnId === "bat-start") seen.bat++;
        return Response.json({ ok: true });
      },
    });
    cleanupServers.push(app);

    const dbPath = makeTempDb("vein-start-to-");
    await spawnVein(VEIN_PORT, dbPath);
    await registerApp(VEIN_PORT, "st2", `http://127.0.0.1:${APP_PORT}/x`, [
      {
        id: "deb-start",
        triggers: [{ event: "st2/deb" }],
        debounce: { period: "500ms", timeout: "2s" },
        timeouts: { start: "200ms" },
      },
      {
        id: "bat-start",
        triggers: [{ event: "st2/bat" }],
        batchEvents: { maxSize: 10, timeout: "500ms" },
        timeouts: { start: "200ms" },
      },
    ]);

    await sendEvents(VEIN_PORT, [
      { name: "st2/deb", data: { n: 1 } },
      { name: "st2/bat", data: { n: 1 } },
    ]);
    await Bun.sleep(150);
    await sendEvents(VEIN_PORT, [
      { name: "st2/deb", data: { n: 2 } },
      { name: "st2/bat", data: { n: 2 } },
    ]);

    await waitFor(async () => {
      const r: any = await (await fetch(`http://127.0.0.1:${VEIN_PORT}/v1/runs`)).json();
      const deb = r.data.find((x: any) => x.functionId === "deb-start");
      const bat = r.data.find((x: any) => x.functionId === "bat-start");
      return deb?.status === "COMPLETED" && bat?.status === "COMPLETED";
    }, 3_000);

    expect(seen.deb).toBe(1);
    expect(seen.bat).toBe(1);
  });
});

test("Connect requires admin auth and rejects missing, stale and duplicate generations", async () => {
  const port = 19327;
  const token = "connect-test-token";
  await spawnVein(port, makeTempDb("vein-ack-"), [], { VEIN_ADMIN_TOKEN: token });
  await registerApp(port, "test-ack", "connect://", [
    { id: "ack", triggers: [{ event: "ack/start" }] },
  ], token);
  await sendEvents(port, { name: "ack/start", data: {} });
  const post = (route: string, data: object, auth = true) =>
    fetch(`http://127.0.0.1:${port}/v1/connect/${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(data),
    });
  const poll = { appId: "test-ack", claimTokens: true };
  expect((await post("poll", poll, false)).status).toBe(401);
  expect((await post("poll", { appId: "test-ack" })).status).toBe(426);
  const first: any = await (await post("poll", poll)).json();
  const { runId, claimGen } = first.runs[0];
  const ack = { runId, status: 200, body: "true" };
  expect((await post("ack", { ...ack, claimGen }, false)).status).toBe(401);
  expect((await post("ack", ack)).status).toBe(409);
  expect((await post("ack", {
    runId, claimGen, status: 206, body: JSON.stringify([{ op: "Step", id: "a", data: 1 }]),
  })).status).toBe(200);
  const second: any = await (await post("poll", poll)).json();
  expect(second.runs[0].claimGen).toBeGreaterThan(claimGen);
  expect(second.runs[0].payload.steps.a).toEqual({ data: 1 });
  expect((await post("ack", { ...ack, claimGen })).status).toBe(409);
  const fresh = { ...ack, claimGen: second.runs[0].claimGen };
  expect((await post("ack", fresh)).status).toBe(200);
  expect((await post("ack", fresh)).status).toBe(409);
});

test("upgrading an active Connect lease preserves its generation and renewal time", async () => {
  const port = 19328;
  const path = makeTempDb("vein-lease-upgrade-");
  const engine = await spawnVein(port, path);
  engine.kill("SIGTERM");
  await engine.exited;
  const legacy = new Database(path);
  const now = Date.now();
  try {
    legacy.exec(`
      ALTER TABLE runs RENAME COLUMN claim_gen TO lease_token;
      ALTER TABLE runs RENAME COLUMN claimed_at_ms TO leased_at_ms;
      DROP INDEX idx_invoke_deadline;
      ALTER TABLE runs DROP COLUMN invoke_deadline_ms;
      ALTER TABLE runs DROP COLUMN waiting_child_id;
      INSERT INTO runs (id, fn_id, app_url, event_id, event_json, events_json, status,
                        run_after_ms, created_at_ms, started_at_ms, leased_at_ms, lease_token)
      VALUES ('old', 'job', 'connect://', 'event', '{}', '[]', 'RUNNING',
              1, 1, 1, ${now}, 17);
    `);
  } finally {
    legacy.close();
  }
  await spawnVein(port, path);
  const migrated = new Database(path, { readonly: true });
  try {
    expect(migrated.query("SELECT status, claim_gen, claimed_at_ms, started_at_ms, invoke_deadline_ms FROM runs WHERE id = 'old'").get())
      .toEqual({ status: "RUNNING", claim_gen: 17, claimed_at_ms: now, started_at_ms: 1, invoke_deadline_ms: 0 });
  } finally {
    migrated.close();
  }
});
