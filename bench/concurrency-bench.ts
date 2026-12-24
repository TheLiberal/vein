// Real Load Benchmark for Vein Blood Engine (4x Async kqueue/epoll Reactors):
// 1. Burst 600 concurrent slow HTTP runs (each takes 300ms — sequential would take 180s!)
//    Measures wall time, peak simultaneous in-flight runs, and Vein process RSS.
// 2. Put 5,000 durable functions into `step.sleep("1h")` and verify RSS stays tiny.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inngest, serve } from "../sdk/src/index.js";

const VEIN_PORT = 18310;
const APP_PORT = 18311;
const VEIN_URL = `http://127.0.0.1:${VEIN_PORT}`;
const APP_URL = `http://127.0.0.1:${APP_PORT}/api/inngest`;

const BURST_COUNT = 600;
const SLEEP_COUNT = 5000;

let inFlight = 0;
let peakInFlight = 0;
let completedActive = 0;

function getRssMb(pid: number): number {
  const res = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
  const kb = Number(res.stdout.toString().trim());
  return Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : 0;
}

const tempDir = mkdtempSync(join(tmpdir(), "vein-load-"));
const dbPath = join(tempDir, "load.db");
const binPath = join(import.meta.dir, "../bin/vein");

const veinProc = Bun.spawn([
  binPath,
  "--port",
  String(VEIN_PORT),
  "--db",
  dbPath,
  "--poll-ms",
  "10",
  "--max-concurrency",
  "1024",
], { stdout: "pipe", stderr: "pipe" });

for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${VEIN_URL}/health`)).ok) break;
  } catch {}
  await Bun.sleep(50);
}

const vein = new Inngest({
  id: "load-bench",
  baseUrl: VEIN_URL,
  eventKey: "bench",
  isDev: true,
});

const slowJob = vein.createFunction(
  { id: "slow-burst-job", retries: 1 },
  { event: "bench/burst" },
  async ({ event }) => {
    inFlight++;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    await Bun.sleep(300);
    inFlight--;
    completedActive++;
    return { idx: event.data.idx };
  }
);

const sleeperJob = vein.createFunction(
  { id: "long-sleeper", retries: 0 },
  { event: "bench/sleep" },
  async ({ step }) => {
    await step.sleep("nap-1h", "1h");
    return { woke: true };
  }
);

const handler = serve({ client: vein, functions: [slowJob, sleeperJob] });
const appServer = Bun.serve({
  port: APP_PORT,
  fetch: (req) =>
    new URL(req.url).pathname === "/api/inngest"
      ? handler.fetch(req)
      : new Response("404", { status: 404 }),
});

await fetch(`${VEIN_URL}/api/v1/apps/sync`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: APP_URL }),
});

console.log(`Baseline Vein RSS: ${getRssMb(veinProc.pid)} MB`);

// ── Test 1: 600 Burst Concurrent Slow Runs ───────────────────────────────────
const burstEvents = Array.from({ length: BURST_COUNT }, (_, idx) => ({
  name: "bench/burst",
  data: { idx },
}));

const tBurstStart = performance.now();
// Send in batches of 100
for (let i = 0; i < burstEvents.length; i += 100) {
  await vein.send(burstEvents.slice(i, i + 100));
}
const ingestMs = Math.round(performance.now() - tBurstStart);

while (completedActive < BURST_COUNT && performance.now() - tBurstStart < 30_000) {
  await Bun.sleep(50);
}
const burstWallMs = Math.round(performance.now() - tBurstStart);
const rssAfterBurst = getRssMb(veinProc.pid);

console.log(`\n=== 600-CONCURRENT BURST RESULTS ===`);
console.log(`Completed:             ${completedActive}/${BURST_COUNT}`);
console.log(`Sequential equivalent: ${BURST_COUNT * 300} ms (180s)`);
console.log(`Vein actual wall time: ${burstWallMs} ms (ingest: ${ingestMs} ms)`);
console.log(`Peak in-flight HTTP:   ${peakInFlight} simultaneous runs`);
console.log(`Vein RSS during burst: ${rssAfterBurst} MB`);

// ── Test 2: 5,000 Concurrently Sleeping Functions ────────────────────────────
const tSleepStart = performance.now();
for (let i = 0; i < SLEEP_COUNT; i += 250) {
  const batch = Array.from({ length: 250 }, (_, j) => ({
    name: "bench/sleep",
    data: { i: i + j },
  }));
  await vein.send(batch);
}
const sleepIngestMs = Math.round(performance.now() - tSleepStart);

// Wait briefly for them to enter SLEEPING state
let health: any = {};
for (let i = 0; i < 60; i++) {
  health = await fetch(`${VEIN_URL}/health`).then((r) => r.json());
  if (health.runs.queued >= SLEEP_COUNT && health.runs.running === 0) break;
  await Bun.sleep(100);
}
const rssAfterSleep = getRssMb(veinProc.pid);

console.log(`\n=== 5,000 SLEEPING FUNCTIONS RESULTS ===`);
console.log(`Ingest 5,000 events:   ${sleepIngestMs} ms`);
console.log(`Engine health:         ${JSON.stringify(health.runs)}`);
console.log(`Vein RSS (5k asleep):  ${rssAfterSleep} MB`);

appServer.stop(true);
veinProc.kill();
rmSync(tempDir, { recursive: true, force: true });
