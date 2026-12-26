// Sustained Linux ARM64 Soak Test for Vein Blood Engine (`epoll` + SQLite WAL `synchronous=FULL`)
//
// Continuously fires multi-step durable workflows for 60 seconds while sampling:
// - Process VmRSS (/proc/$PID/status on Linux, ps fallback on macOS)
// - Open file descriptors (/proc/$PID/fd on Linux)
// - SQLite .db and .db-wal file sizes on disk
// - Throughput (runs/sec) and end-to-end latency percentiles (p50/p95/p99)

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inngest, serve } from "../sdk/src/index.js";

const VEIN_PORT = 18370;
const APP_PORT = 18371;
const VEIN_URL = `http://127.0.0.1:${VEIN_PORT}`;
const APP_URL = `http://127.0.0.1:${APP_PORT}/api/inngest`;
const SOAK_DURATION_MS = Number(process.env.SOAK_MS ?? 60_000);
const WAVE_SIZE = Number(process.env.WAVE_SIZE ?? 50);
const WAVE_INTERVAL_MS = Number(process.env.WAVE_INTERVAL_MS ?? 250);

function getMetrics(pid: number, dbPath: string) {
  let rssMb = 0;
  let openFds = -1;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
    if (m) rssMb = Number(m[1]) / 1024;
    openFds = readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    if (process.platform !== "darwin") throw new Error(`Cannot sample process ${pid}`);
    const ps = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
    const rssKb = Number(ps.stdout.toString().trim());
    if (ps.exitCode !== 0 || !(rssKb > 0)) throw new Error(`Cannot sample RSS for ${pid}`);
    rssMb = rssKb / 1024;
    const lsof = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-p", String(pid), "-Ff"]);
    if (lsof.exitCode !== 0) throw new Error(`Cannot sample descriptors for ${pid}`);
    openFds = (lsof.stdout.toString().match(/^f\d+$/gm) ?? []).length;
  }
  const safeSize = (p: string) => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  };
  return {
    rssMb: Number(rssMb.toFixed(1)),
    openFds,
    dbKb: Math.round(safeSize(dbPath) / 1024),
    walKb: Math.round(safeSize(`${dbPath}-wal`) / 1024),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function main() {
  const tempDir = mkdtempSync(join(tmpdir(), "vein-soak-"));
  const dbPath = join(tempDir, "soak.db");
  const binPath = join(import.meta.dir, "../bin/vein");

  const latencies: number[] = [];
  let completed = 0;
  let sent = 0;

  const vein = new Inngest({
    id: "soak-app",
    baseUrl: VEIN_URL,
    eventKey: "soak-key",
    isDev: true,
  });

  const soakFn = vein.createFunction(
    { id: "soak-two-step", retries: 2 },
    { event: "soak/job" },
    async ({ event, step }) => {
      const a = await step.run("step-a", async () => ({
        id: event.data.id,
        ok: true,
      }));
      const b = await step.run("step-b", async () => ({
        id: a.id,
        done: true,
      }));
      completed++;
      latencies.push(Date.now() - (event.data.sentAt as number));
      return b;
    }
  );

  const handler = serve({ client: vein, functions: [soakFn] });
  const appServer = Bun.serve({
    port: APP_PORT,
    fetch: (req) =>
      new URL(req.url).pathname === "/api/inngest"
        ? handler.fetch(req)
        : new Response("404", { status: 404 }),
  });

  const proc = Bun.spawn(
    [
      binPath,
      "--port",
      String(VEIN_PORT),
      "--db",
      dbPath,
      "--poll-ms",
      "10",
      "--sync-mode",
      "full",
      "--max-concurrency",
      "512",
    ],
    { stdout: "ignore", stderr: "inherit" }
  );

  try {
    // Wait for health
    const startWait = Date.now();
    while (Date.now() - startWait < 10_000) {
      try {
        if ((await fetch(`${VEIN_URL}/health`)).ok) break;
      } catch {}
      await Bun.sleep(30);
    }

    await fetch(`${VEIN_URL}/api/v1/apps/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: APP_URL }),
    });

    const baseline = getMetrics(proc.pid, dbPath);
    console.log(
      `[soak] start: pid=${proc.pid} rss=${baseline.rssMb}MB fds=${baseline.openFds} target=${SOAK_DURATION_MS / 1000}s wave=${WAVE_SIZE}/${WAVE_INTERVAL_MS}ms`
    );

    const startTime = Date.now();
    let lastSample = startTime;
    const samples: Array<{ sec: number; sent: number; completed: number; rssMb: number; openFds: number; dbKb: number; walKb: number }> = [];

    while (Date.now() - startTime < SOAK_DURATION_MS) {
      const waveStart = Date.now();
      const now = Date.now();
      const batch = Array.from({ length: WAVE_SIZE }, (_, i) => ({
        name: "soak/job",
        data: { id: sent + i, sentAt: now },
      }));
      await vein.send(batch);
      sent += WAVE_SIZE;

      if (Date.now() - lastSample >= 10_000) {
        lastSample = Date.now();
        const m = getMetrics(proc.pid, dbPath);
        const sec = Math.round((lastSample - startTime) / 1000);
        samples.push({ sec, sent, completed, ...m });
        console.log(
          `[soak] t=${sec}s sent=${sent} completed=${completed} rss=${m.rssMb}MB fds=${m.openFds} db=${m.dbKb}KB wal=${m.walKb}KB`
        );
      }

      const elapsed = Date.now() - waveStart;
      if (elapsed < WAVE_INTERVAL_MS) {
        await Bun.sleep(WAVE_INTERVAL_MS - elapsed);
      }
    }

    // Drain remaining runs (up to 15s)
    const drainStart = Date.now();
    while (completed < sent && Date.now() - drainStart < 15_000) {
      await Bun.sleep(50);
    }

    const totalSec = (Date.now() - startTime) / 1000;
    const finalM = getMetrics(proc.pid, dbPath);
    const health = await fetch(`${VEIN_URL}/health`).then((r) => r.json());
    latencies.sort((a, b) => a - b);

    console.log(`\n=== ${process.platform} ${process.arch} SOAK SUMMARY ===`);
    console.log(`Duration:         ${totalSec.toFixed(1)}s`);
    console.log(`Runs completed:   ${completed}/${sent} (${(completed / totalSec).toFixed(1)} runs/sec, ${((completed * 2) / totalSec).toFixed(1)} steps/sec)`);
    console.log(`E2E Latency:      p50=${percentile(latencies, 50)}ms p95=${percentile(latencies, 95)}ms p99=${percentile(latencies, 99)}ms max=${latencies[latencies.length - 1] ?? 0}ms`);
    console.log(`Memory (VmRSS):   baseline=${baseline.rssMb}MB -> final=${finalM.rssMb}MB`);
    console.log(`Open FDs:         baseline=${baseline.openFds} -> final=${finalM.openFds}`);
    console.log(`Disk usage:       db=${finalM.dbKb}KB wal=${finalM.walKb}KB`);
    console.log(`Engine health:    ${JSON.stringify(health)}`);

    const t20 = samples.find((s) => s.sec >= 20);
    if (completed !== sent) {
      throw new Error(`Incomplete soak: ${completed}/${sent}`);
    }
    if (t20 && finalM.openFds > t20.openFds + 20) {
      throw new Error(`FD growth detected: t=20s=${t20.openFds} -> final=${finalM.openFds}`);
    }
    if (t20 && finalM.rssMb > t20.rssMb + 25) {
      throw new Error(`RSS growth detected: t=20s=${t20.rssMb}MB -> final=${finalM.rssMb}MB`);
    }
  } finally {
    appServer.stop(true);
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
