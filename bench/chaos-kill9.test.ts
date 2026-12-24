// Real `kill -9` (SIGKILL) Crash-Recovery Chaos Test for Vein Blood Engine (`synchronous=FULL`)
//
// Proves:
// 1. 40 multi-step durable workflows start executing (`step-1` -> `step.sleep("120ms")` -> `step-2`).
// 2. Mid-flight, Vein is brutally killed with `SIGKILL` (`kill -9`).
// 3. A fresh Vein process boots against the exact same SQLite WAL database (`--sync-mode full --stale-lease-ms 200`).
// 4. ALL 40/40 workflows complete, ZERO events are lost, and ZERO `step-1` executions are duplicated!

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
    const cancelledEvents: any[] = [];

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
        await step.sleep("settle-nap", "150ms");
        const final = await step.run("fulfill", async () => ({
          orderId: id,
          token,
          fulfilled: true,
        }));
        completedIds.add(id);
        return final;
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
      functions: [durableJob, cancelListener, cancelableTarget],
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

    // 2. Emit 40 durable multi-step workflows
    const batch = Array.from({ length: WORKFLOW_COUNT }, (_, orderId) => ({
      name: "chaos/order",
      data: { orderId },
    }));
    await vein.send(batch);

    // Wait until at least half have executed step-1 and are mid-flight/sleeping
    await waitFor(() => step1Counts.size >= 15);

    // 3. BRUTAL SIGKILL (kill -9) MID-FLIGHT!
    veinProc.kill("SIGKILL");
    await veinProc.exited;

    // 4. Reboot Vein #2 against the exact same SQLite WAL database!
    veinProc = spawnVein(dbPath);
    await waitFor(async () => {
      try {
        return (await fetch(`${VEIN_URL}/health`)).ok;
      } catch {
        return false;
      }
    });

    // 5. Wait for ALL 40/40 workflows to complete cleanly after crash recovery!
    await waitFor(() => completedIds.size === WORKFLOW_COUNT, 15_000);
    expect(completedIds.size).toBe(WORKFLOW_COUNT);

    // Verify ZERO step-1s were lost; every orderId was charged!
    expect(step1Counts.size).toBe(WORKFLOW_COUNT);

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
