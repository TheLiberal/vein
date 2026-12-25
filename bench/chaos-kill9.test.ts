// Real `kill -9` (SIGKILL) OS Process Crash-Recovery Chaos Test for Vein Blood Engine (`synchronous=FULL`)
//
// Scope: Tests OS process crash recovery against the same local SQLite WAL file (note: SIGKILL
// preserves the OS page cache, so this verifies SQLite WAL recovery and lease reclamation after
// sudden process termination — NOT power-loss fsync durability or off-host backup recovery).
//
// Proves:
// 1. 40 multi-step durable workflows execute `step-1` -> `step.sleep("1500ms")` -> `step-2`,
//    and 3 additional in-flight workflows block inside a step handler so they are actively `RUNNING`.
// 2. Once all 40 durable workflows have durably committed `step-1` (`SLEEPING`) AND all 3 in-flight
//    workflows are actively `RUNNING`, Vein is killed with `SIGKILL` (`kill -9`).
// 3. A fresh Vein process boots against the exact same SQLite WAL database (`--sync-mode full --stale-lease-ms 250`).
// 4. ALL 40/40 durable workflows complete with ZERO lost events and ZERO duplicate `step-1` invocations
//    (total invocation count == distinct IDs), AND all 3 `RUNNING` workflows are reclaimed via stale-lease
//    recovery and reach `COMPLETED` in the engine.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inngest, serve } from "../sdk/src/index.js";

const VEIN_PORT = 18360;
const APP_PORT = 18361;
const VEIN_URL = `http://127.0.0.1:${VEIN_PORT}`;
const APP_URL = `http://127.0.0.1:${APP_PORT}/api/inngest`;
const WORKFLOW_COUNT = 40;
const IN_FLIGHT_COUNT = 3;

let tempDir: string;
let veinProc: ReturnType<typeof Bun.spawn> | undefined;
let appServer: ReturnType<typeof Bun.serve> | undefined;

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  timeoutMs = 15_000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await check();
    if (v) return v;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function spawnVein(dbPath: string) {
  const binPath = join(import.meta.dir, "../bin/vein");
  return Bun.spawn([
    binPath,
    "--port",
    String(VEIN_PORT),
    "--db",
    dbPath,
    "--poll-ms",
    "15",
    "--sync-mode",
    "full",
    "--stale-lease-ms",
    "250",
  ]);
}

afterAll(() => {
  appServer?.stop(true);
  veinProc?.kill("SIGKILL");
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein Phase 1 Crash-Recovery Chaos Test (SIGKILL + synchronous=FULL)", () => {
  test("survives kill -9 mid-flight with 0 lost workflows and 0 duplicate step-1 executions", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vein-chaos-"));
    const dbPath = join(tempDir, "chaos.db");

    const step1Counts = new Map<number, number>();
    const completedIds = new Set<number>();
    const inFlightEnteredIds = new Set<number>();
    const inFlightCompletedIds = new Set<number>();
    const cancelledEvents: any[] = [];
    let releaseInFlightBarrier: (() => void) | undefined;
    let barrierReleased = false;
    const inFlightBarrier = new Promise<void>((resolve) => {
      releaseInFlightBarrier = () => {
        barrierReleased = true;
        resolve();
      };
    });

    const vein = new Inngest({
      id: "chaos-app",
      baseUrl: VEIN_URL,
      eventKey: "chaos-key",
      isDev: true,
    });

    const durableJob = vein.createFunction(
      { id: "chaos-durable", retries: 2 },
      { event: "chaos/order" },
      async ({ event, step }) => {
        const id = event.data.orderId as number;
        const token = await step.run("charge-once", async () => {
          step1Counts.set(id, (step1Counts.get(id) ?? 0) + 1);
          return `tok_${id}`;
        });
        await step.sleep("settle-nap", "1500ms");
        const final = await step.run("fulfill", async () => ({
          orderId: id,
          token,
          fulfilled: true,
        }));
        completedIds.add(id);
        return final;
      }
    );

    const inFlightJob = vein.createFunction(
      { id: "chaos-inflight-lease", retries: 2 },
      { event: "chaos/inflight" },
      async ({ event, step }) => {
        const id = event.data.jobId as number;
        const result = await step.run("blocked-until-restart", async () => {
          if (!barrierReleased) {
            inFlightEnteredIds.add(id);
            await inFlightBarrier;
          }
          return { jobId: id, recovered: true };
        });
        inFlightCompletedIds.add(id);
        return result;
      }
    );

    const cancelListener = vein.createFunction(
      { id: "cancel-audit" },
      { event: "inngest/function.cancelled" },
      async ({ event }) => {
        cancelledEvents.push(event.data);
        return { audited: true };
      }
    );

    const cancelableTarget = vein.createFunction(
      {
        id: "cancel-target",
        cancelOn: [{ event: "chaos/abort", match: "data.tag" }],
      },
      { event: "chaos/start-abortable" },
      async ({ step }) => {
        await step.sleep("wait-forever", "1h");
        return { done: true };
      }
    );

    const handler = serve({
      client: vein,
      functions: [durableJob, inFlightJob, cancelListener, cancelableTarget],
      streaming: "force",
    });

    appServer = Bun.serve({
      port: APP_PORT,
      fetch: (req) =>
        new URL(req.url).pathname === "/api/inngest"
          ? handler.fetch(req)
          : new Response("404", { status: 404 }),
    });

    // 1. Boot Vein #1 with synchronous=FULL
    veinProc = spawnVein(dbPath);
    await waitFor(async () => {
      try {
        return (await fetch(`${VEIN_URL}/health`)).ok;
      } catch {
        return false;
      }
    });

    await fetch(`${VEIN_URL}/api/v1/apps/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: APP_URL }),
    });

    // 2a. Emit 40 durable multi-step workflows and wait until all 40 have durably committed
    // step-1 and entered SLEEPING (separate from the blocked in-flight batch so the reactor
    // persists all 40 step-1 results before the in-flight barrier starts).
    const batch = Array.from({ length: WORKFLOW_COUNT }, (_, orderId) => ({
      name: "chaos/order",
      data: { orderId },
    }));
    await vein.send(batch);

    await waitFor(async () => {
      if (step1Counts.size < WORKFLOW_COUNT) return false;
      const r = (await fetch(`${VEIN_URL}/v1/runs`).then((x) => x.json())) as any;
      const runs = (r.data ?? []) as any[];
      const sleeping = runs.filter(
        (x) => x.functionId === "chaos-app-chaos-durable" && x.status === "SLEEPING"
      ).length;
      return sleeping === WORKFLOW_COUNT;
    });

    // 2b. Emit 3 in-flight workflows that block in their handler so they are actively RUNNING
    // when SIGKILL hits (exercising --stale-lease-ms 250 reclamation on reboot).
    const inFlightBatch = Array.from({ length: IN_FLIGHT_COUNT }, (_, jobId) => ({
      name: "chaos/inflight",
      data: { jobId },
    }));
    await vein.send(inFlightBatch);

    await waitFor(async () => {
      if (inFlightEnteredIds.size < IN_FLIGHT_COUNT) return false;
      const r = (await fetch(`${VEIN_URL}/v1/runs`).then((x) => x.json())) as any;
      const runs = (r.data ?? []) as any[];
      const sleeping = runs.filter(
        (x) => x.functionId === "chaos-app-chaos-durable" && x.status === "SLEEPING"
      ).length;
      const running = runs.filter(
        (x) => x.functionId === "chaos-app-chaos-inflight-lease" && x.status === "RUNNING"
      ).length;
      return sleeping === WORKFLOW_COUNT && running === IN_FLIGHT_COUNT;
    });

    // 3. BRUTAL SIGKILL (kill -9) MID-FLIGHT!
    veinProc.kill("SIGKILL");
    await veinProc.exited;
    releaseInFlightBarrier?.();

    // 4. Reboot Vein #2 against the exact same SQLite WAL database!
    veinProc = spawnVein(dbPath);
    await waitFor(async () => {
      try {
        return (await fetch(`${VEIN_URL}/health`)).ok;
      } catch {
        return false;
      }
    });

    // 5. Wait for ALL 40/40 durable workflows AND all 3/3 reclaimed in-flight workflows to reach COMPLETED!
    await waitFor(async () => {
      if (completedIds.size !== WORKFLOW_COUNT || inFlightCompletedIds.size !== IN_FLIGHT_COUNT) {
        return false;
      }
      const r = (await fetch(`${VEIN_URL}/v1/runs`).then((x) => x.json())) as any;
      const runs = (r.data ?? []) as any[];
      const durableDone = runs.filter(
        (x) => x.functionId === "chaos-app-chaos-durable" && x.status === "COMPLETED"
      ).length;
      const inflightDone = runs.filter(
        (x) => x.functionId === "chaos-app-chaos-inflight-lease" && x.status === "COMPLETED"
      ).length;
      return durableDone === WORKFLOW_COUNT && inflightDone === IN_FLIGHT_COUNT;
    }, 15_000);
    expect(completedIds.size).toBe(WORKFLOW_COUNT);
    expect(inFlightCompletedIds.size).toBe(IN_FLIGHT_COUNT);

    // Verify ZERO step-1s were lost AND ZERO step-1s were duplicated:
    // total invocation count must equal distinct orderIds (every orderId executed exactly once).
    const totalStep1Invocations = Array.from(step1Counts.values()).reduce((sum, n) => sum + n, 0);
    expect(step1Counts.size).toBe(WORKFLOW_COUNT);
    expect(totalStep1Invocations).toBe(WORKFLOW_COUNT);

    // 6. Also verify `inngest/function.cancelled` emission on cancelOn!
    await vein.send({ name: "chaos/start-abortable", data: { tag: "t-42" } });
    await waitFor(async () => {
      const r = (await fetch(`${VEIN_URL}/v1/runs`).then((x) => x.json())) as any;
      return r.data.find((x: any) => x.functionId === "chaos-app-cancel-target" && x.status === "SLEEPING");
    });
    await vein.send({ name: "chaos/abort", data: { tag: "t-42" } });
    await waitFor(() => cancelledEvents.length >= 1);
    expect(cancelledEvents[0].function_id).toBe("chaos-app-cancel-target");
  });
});
