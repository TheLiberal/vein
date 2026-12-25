// Split-brain fencing regression tests for Vein Blood Engine (`VEIN_CELL_EPOCH`, `VEIN_START_FENCED`, `VEIN_LEASE_URL`).
//
// Proves:
// 1. Invalid/unparseable/empty/overflowing VEIN_CELL_EPOCH and invalid VEIN_START_FENCED or lease interval >= TTL fail startup fast.
// 2. When VEIN_CELL_EPOCH > 0, X-Vein-Cell-Epoch is required on all non-probe HTTP routes (412 if missing, 409 if lower, 400 if invalid).
// 3. Unauthenticated callers (probe routes, wrong event key, missing admin token) CANNOT permanently fence a running cell.
// 4. Observing a higher epoch on an authenticated route permanently fences the cell AND persists the fence in SQLite so restarts cannot resurrect its workers; /healthz stays 200 (k8s liveness), /readyz & /health & APIs return 412, and all 4 workers halt so a fenced epoch 1 cell NEVER dispatches a waking sleeping step.
// 5. Outbound webhook dispatches include X-Vein-Cell-Epoch when cell_epoch > 0.
// 6. VEIN_START_FENCED=1 with VEIN_LEASE_URL stays in STANDBY (even on 409 Conflict), promotes to ACTIVE on 200, enforces monotonic lease TTL strictly (even against hanging lease servers), and permanently fences on expiry.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "../bin/vein");
const tempDirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

function makeDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return join(dir, "vein.db");
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  stepMs = 40
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function spawnVein(
  port: number,
  dbPath: string,
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {}
) {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  const proc = Bun.spawn(
    [BIN, "--port", String(port), "--db", dbPath, "--poll-ms", "15", ...extraArgs],
    { stdout: "pipe", stderr: "pipe", env }
  );
  procs.push(proc);
  return proc;
}

async function waitForHttp(port: number, path = "/health", expectedStatus?: number) {
  await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      return expectedStatus !== undefined ? r.status === expectedStatus : r.ok;
    } catch {
      return false;
    }
  });
}

async function registerFn(
  port: number,
  appName: string,
  url: string,
  functions: any[],
  headers: Record<string, string> = {}
) {
  const r = await fetch(`http://127.0.0.1:${port}/fn/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ appName, url, env: "prod", functions }),
  });
  return { status: r.status, text: await r.text() };
}

async function sendEvent(
  port: number,
  ev: any,
  headers: Record<string, string> = {},
  key = "k"
) {
  const r = await fetch(`http://127.0.0.1:${port}/e/${key}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(ev),
  });
  return { status: r.status, text: await r.text() };
}

afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Split-Brain Fencing (VEIN_CELL_EPOCH / VEIN_START_FENCED / VEIN_LEASE_URL)", () => {
  test("fails startup fast on invalid/empty/leading-zero/overflow VEIN_CELL_EPOCH, invalid VEIN_START_FENCED, or interval >= TTL", async () => {
    for (const bad of ["", "not-a-number", "-1", "1.5", "   ", "08", "+5", "9223372036854775808"]) {
      const dbPath = makeDbPath("vein-bad-epoch-");
      const p = Bun.spawn([BIN, "--port", "19201", "--db", dbPath], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, VEIN_CELL_EPOCH: bad },
      });
      const exitCode = await p.exited;
      expect(exitCode).toBe(2);
    }

    // Invalid VEIN_START_FENCED fails fast
    const dbSf = makeDbPath("vein-bad-sf-");
    const pSf = Bun.spawn([BIN, "--port", "19201", "--db", dbSf], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, VEIN_START_FENCED: "on" },
    });
    expect(await pSf.exited).toBe(2);

    // VEIN_LEASE_INTERVAL_MS >= VEIN_LEASE_TTL_MS fails fast
    const dbIv = makeDbPath("vein-bad-iv-");
    const pIv = Bun.spawn([BIN, "--port", "19201", "--db", dbIv], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        VEIN_LEASE_URL: "http://127.0.0.1:9/lease",
        VEIN_LEASE_TTL_MS: "500",
        VEIN_LEASE_INTERVAL_MS: "500",
      },
    });
    expect(await pIv.exited).toBe(2);
  });

  test("enforces X-Vein-Cell-Epoch and prevents unauthenticated permanent fencing DoS", async () => {
    const port = 19202;
    const dbPath = makeDbPath("vein-epoch-hdr-");
    const p = spawnVein(port, dbPath, [], {
      VEIN_CELL_EPOCH: "5",
      VEIN_EVENT_KEY: "secret-ev",
      VEIN_ADMIN_TOKEN: "secret-adm",
    });
    await waitForHttp(port, "/health", 200);

    // Health/readiness probes succeed without header while active
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);

    // Unauthenticated higher-epoch on /health, /, /fn/register, /v1/connect/poll, wrong event key, or missing admin token must NOT permanently fence!
    expect(
      (await fetch(`http://127.0.0.1:${port}/health`, { headers: { "X-Vein-Cell-Epoch": "999" } })).status
    ).toBe(412);
    expect(
      (await fetch(`http://127.0.0.1:${port}/`, { headers: { "X-Vein-Cell-Epoch": "999" } })).status
    ).toBe(412);
    expect(
      (await registerFn(port, "evil", "http://127.0.0.1:9/x", [], { "X-Vein-Cell-Epoch": "999" })).status
    ).toBe(412);
    expect(
      (await fetch(`http://127.0.0.1:${port}/v1/connect/poll`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Vein-Cell-Epoch": "999" },
        body: "{}",
      })).status
    ).toBe(412);
    expect(
      (await sendEvent(port, { name: "test/ev", data: {} }, { "X-Vein-Cell-Epoch": "999" }, "wrong-key")).status
    ).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${port}/v1/runs`, { headers: { "X-Vein-Cell-Epoch": "999" } })).status
    ).toBe(401);
    // Out-of-range (> i64::MAX) epoch header returns 400 and does NOT fence
    expect(
      (await sendEvent(port, { name: "test/ev", data: {} }, { "X-Vein-Cell-Epoch": "18446744073709551615" }, "secret-ev")).status
    ).toBe(400);

    // Cell is STILL healthy and active!
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);

    // Missing header on authenticated API/ingest routes returns 412
    expect((await sendEvent(port, { name: "test/ev", data: {} }, {}, "secret-ev")).status).toBe(412);
    expect((await registerFn(port, "a", "http://127.0.0.1:9/x", [])).status).toBe(412);
    expect(
      (await fetch(`http://127.0.0.1:${port}/v1/runs`, { headers: { Authorization: "Bearer secret-adm" } })).status
    ).toBe(412);

    // Invalid header returns 400; lower epoch returns 409 and does NOT fence
    expect(
      (await sendEvent(port, { name: "test/ev", data: {} }, { "X-Vein-Cell-Epoch": "abc" }, "secret-ev")).status
    ).toBe(400);
    expect(
      (await sendEvent(port, { name: "test/ev", data: {} }, { "X-Vein-Cell-Epoch": "4" }, "secret-ev")).status
    ).toBe(409);

    // Matching epoch + valid event key succeeds
    expect(
      (await sendEvent(port, { name: "test/ev", data: {} }, { "X-Vein-Cell-Epoch": "5" }, "secret-ev")).status
    ).toBe(200);

    p.kill("SIGKILL");
    await p.exited;
  });

  test("fenced epoch 1 cell halts all workers, persists fence across restart, and NEVER dispatches waking sleeping step (d_fence regression)", async () => {
    const port1 = 19211;
    const port2 = 19212;
    const appPort = 19213;
    const postSleepHits: Array<{ runId: string; epoch: string | null }> = [];

    const app = Bun.serve({
      port: appPort,
      fetch: async (req) => {
        if (req.method !== "POST") return new Response("");
        const body: any = await req.json();
        const epoch = req.headers.get("x-vein-cell-epoch");
        if (!("nap" in body.steps)) {
          return new Response(
            JSON.stringify([{ op: "Sleep", id: "nap", opts: { duration: "2s" } }]),
            { status: 206, headers: { "content-type": "application/json" } }
          );
        }
        postSleepHits.push({ runId: body.ctx.run_id, epoch });
        return Response.json({ done: true });
      },
    });
    servers.push(app);

    const dbPath = makeDbPath("vein-dfence-");
    const p1 = spawnVein(port1, dbPath, ["--cell-epoch", "1", "--sync-mode", "full"]);
    await waitForHttp(port1, "/health", 200);

    const regRes = await registerFn(
      port1,
      "d",
      `http://127.0.0.1:${appPort}/x`,
      [{ id: "wf", triggers: [{ event: "go" }] }],
      { "X-Vein-Cell-Epoch": "1" }
    );
    expect(regRes.status).toBe(200);

    const evRes = await sendEvent(port1, { name: "go", data: {} }, { "X-Vein-Cell-Epoch": "1" });
    expect(evRes.status).toBe(200);

    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${port1}/v1/runs`, {
        headers: { "X-Vein-Cell-Epoch": "1" },
      });
      const json: any = await r.json();
      return json.data?.some((run: any) => run.status === "SLEEPING");
    });

    // Snapshot DB and boot epoch 2 cell
    const db2Path = `${dbPath}.r`;
    const backup = Bun.spawnSync(["/usr/bin/sqlite3", dbPath, `.backup ${db2Path}`]);
    expect(backup.exitCode).toBe(0);

    const p2 = spawnVein(port2, db2Path, ["--cell-epoch", "2", "--sync-mode", "full"]);
    await waitForHttp(port2, "/health", 200);

    // Trigger fencing on epoch 1 cell via epoch 2 header
    const fenceRes = await sendEvent(port1, { name: "go", data: {} }, { "X-Vein-Cell-Epoch": "2" });
    expect(fenceRes.status).toBe(412);

    // Epoch 1 cell must reject traffic & /readyz & /health with 412, while /healthz stays 200 (k8s liveness)
    expect((await sendEvent(port1, { name: "noop", data: {} })).status).toBe(412);
    expect((await sendEvent(port1, { name: "noop", data: {} }, { "X-Vein-Cell-Epoch": "1" })).status).toBe(412);
    expect((await fetch(`http://127.0.0.1:${port1}/health`)).status).toBe(412);
    expect((await fetch(`http://127.0.0.1:${port1}/readyz`)).status).toBe(412);
    expect((await fetch(`http://127.0.0.1:${port1}/healthz`)).status).toBe(200);

    // Restart epoch 1 against the SAME database -> persisted fence MUST keep it FENCED (never resurrect workers!)
    p1.kill("SIGKILL");
    await p1.exited;
    const p1Restarted = spawnVein(port1, dbPath, ["--cell-epoch", "1", "--sync-mode", "full"]);
    await waitForHttp(port1, "/healthz", 200);
    expect((await fetch(`http://127.0.0.1:${port1}/readyz`)).status).toBe(412);
    expect((await sendEvent(port1, { name: "noop", data: {} }, { "X-Vein-Cell-Epoch": "1" })).status).toBe(412);

    // Wait past the 2s sleep window so both cells would have woken the timer if unfenced
    await Bun.sleep(3200);

    // Exactly ONE dispatch — strictly from epoch 2, ZERO from fenced/restarted epoch 1!
    expect(postSleepHits.length).toBe(1);
    expect(postSleepHits[0]!.epoch).toBe("2");

    p1Restarted.kill("SIGKILL");
    p2.kill("SIGKILL");
    await Promise.all([p1Restarted.exited, p2.exited]);

    // Legitimate successor epoch 2 MUST be allowed to boot on epoch 1's fenced DB, while epoch 0 MUST be refused!
    const pZero = Bun.spawn([BIN, "--port", String(port1), "--db", dbPath], { stdout: "pipe", stderr: "pipe" });
    expect(await pZero.exited).toBe(2);

    const pPromote = spawnVein(port1, dbPath, ["--cell-epoch", "2", "--sync-mode", "full"]);
    await waitForHttp(port1, "/readyz", 200);
    pPromote.kill("SIGKILL");
    await pPromote.exited;
    app.stop(true);
  }, 15_000);

  test("VEIN_START_FENCED=1 with VEIN_LEASE_URL survives 409 in STANDBY, activates on 200, and fences strictly on monotonic TTL expiry", async () => {
    const port = 19221;
    const leasePort = 19222;
    const appPort = 19223;
    let leaseMode: "conflict" | "ok" | "hang" = "conflict";
    const stepHits: string[] = [];

    const leaseServer = Bun.serve({
      port: leasePort,
      fetch: async () => {
        if (leaseMode === "conflict") return new Response("held-by-other", { status: 409 });
        if (leaseMode === "hang") {
          await Bun.sleep(5000);
          return new Response("too-late", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      },
    });
    servers.push(leaseServer);

    const app = Bun.serve({
      port: appPort,
      fetch: async (req) => {
        if (req.method !== "POST") return new Response("");
        const body: any = await req.json();
        if (!("nap" in body.steps)) {
          stepHits.push("initial");
          return new Response(
            JSON.stringify([{ op: "Sleep", id: "nap", opts: { duration: "1500ms" } }]),
            { status: 206, headers: { "content-type": "application/json" } }
          );
        }
        stepHits.push("post-sleep");
        return Response.json({ ok: true });
      },
    });
    servers.push(app);

    const dbPath = makeDbPath("vein-lease-");
    const p = spawnVein(
      port,
      dbPath,
      ["--cell-epoch", "3"],
      {
        VEIN_START_FENCED: "1",
        VEIN_LEASE_URL: `http://127.0.0.1:${leasePort}/lease`,
        VEIN_LEASE_TTL_MS: "500",
        VEIN_LEASE_INTERVAL_MS: "100",
      }
    );

    // Wait for STANDBY and verify 409 Conflict does NOT permanently fence standby
    await waitForHttp(port, "/healthz", 200);
    await Bun.sleep(300);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(503);
    expect((await sendEvent(port, { name: "lease/go", data: {} }, { "X-Vein-Cell-Epoch": "3" })).status).toBe(412);

    // Grant lease -> cell promotes from STANDBY to ACTIVE
    leaseMode = "ok";
    await waitForHttp(port, "/readyz", 200);

    expect(
      (
        await registerFn(
          port,
          "lease-app",
          `http://127.0.0.1:${appPort}/x`,
          [{ id: "lease-wf", triggers: [{ event: "lease/go" }] }],
          { "X-Vein-Cell-Epoch": "3" }
        )
      ).status
    ).toBe(200);

    expect(
      (await sendEvent(port, { name: "lease/go", data: {} }, { "X-Vein-Cell-Epoch": "3" })).status
    ).toBe(200);

    await waitFor(() => stepHits.includes("initial"));

    // Simulate HANGING lease server -> monotonic TTL (500ms) MUST fence promptly without waiting 5000ms!
    const hangStart = Date.now();
    leaseMode = "hang";
    await waitForHttp(port, "/health", 412);
    const fencedAfterMs = Date.now() - hangStart;
    expect(fencedAfterMs).toBeLessThan(1200);

    // Wait past the 1500ms sleep window — fenced cell must NEVER dispatch post-sleep step!
    await Bun.sleep(1700);
    expect(stepHits).toEqual(["initial"]);

    p.kill("SIGKILL");
    await p.exited;
    leaseServer.stop(true);
    app.stop(true);
  }, 15_000);
});
