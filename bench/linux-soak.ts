// bun bench/linux-soak.ts --duration-sec 30 [--drill-dir NEW_DIR]
// Drill mode uses the local S3Mock bucket from nightly-soak.yml. Keep it running
// until deploy/restore-drill.sh --soak NEW_DIR has checked the remote replica.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { connect, Inngest, serve } from "../sdk/src/index.js";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "duration-sec": { type: "string" },
    "drill-dir": { type: "string" },
  },
});
function positive(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid positive integer: ${value}`);
  return n;
}
const duration =
  values["duration-sec"] !== undefined
    ? positive(values["duration-sec"]) * 1000
    : positive(process.env.SOAK_MS ?? 60000);
if (duration < 8000) throw new Error("Allow at least 8 seconds for two warmups and a crash");
const waveSize = positive(process.env.WAVE_SIZE ?? 50);
const interval = positive(process.env.WAVE_INTERVAL_MS ?? 250);
const p99Limit = positive(process.env.SOAK_P99_MS ?? 3000);
const walLimit = positive(process.env.SOAK_WAL_MB ?? 128) * 1024 ** 2;
const drill = values["drill-dir"] && resolve(values["drill-dir"]);
const baseUrl = "http://127.0.0.1:18370";
const bin = process.env.VEIN_BIN ?? join(import.meta.dir, "../bin/vein");
const ls = process.env.LITESTREAM_BIN ?? "litestream";

function sample(pid: number, db: string) {
  let rss: number, fds: number;
  if (process.platform === "darwin") {
    const ps = Bun.spawnSync(["/bin/ps", "-o", "rss=", "-p", String(pid)]);
    const files = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-p", String(pid), "-Ff"]);
    if (ps.exitCode || files.exitCode) throw new Error("ps/lsof failed");
    rss = Number(ps.stdout.toString().trim());
    fds = (files.stdout.toString().match(/^f\d+$/gm) ?? []).length;
  } else {
    rss = Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)?.[1]);
    fds = readdirSync(`/proc/${pid}/fd`).length;
  }
  if (!(rss > 0 && fds > 0)) throw new Error("Missing process metrics");
  const wal = statSync(db + "-wal").size;
  if (wal > walLimit) throw new Error(`WAL budget exceeded: ${wal} > ${walLimit}`);
  return { rss, fds, wal };
}

async function request(path: string, body?: object) {
  const response = await fetch(baseUrl + path, {
    method: body ? "POST" : "GET",
    signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
}

async function main() {
  if (drill) mkdirSync(drill, { mode: 0o700 });
  const dir = drill || mkdtempSync(join(tmpdir(), "vein-soak-"));
  const path = join(dir, "soak.db");
  const cfg = join(dir, "litestream.yml");
  const client = new Inngest({ id: "soak", baseUrl, eventKey: "soak", isDev: true });
  const worker = new Inngest({ id: "worker", baseUrl, eventKey: "soak", isDev: true });
  const job = client.createFunction(
    { id: "job", retries: 2 },
    { event: "soak/job" },
    async ({ event, step, attempt }) => {
      if (event.data.kind === "retry" && attempt === 0) throw new Error("planned retry");
      if (event.data.kind === "sleep") await step.sleep("nap", "300ms");
      if (event.data.kind === "cancel") await step.sleep("cancel", "1m");
      const id = await step.run("first", async () => event.id);
      return step.run("second", async () => id);
    },
  );
  const connected = worker.createFunction(
    { id: "pull" },
    { event: "soak/connect" },
    async ({ event, step }) => step.run("pull", async () => event.id),
  );
  const handler = serve({ client, functions: [job] });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler.fetch(req) });
  // S3Mock ignores signatures. Never forward a real AWS session to localhost.
  const replicaEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    AWS_ACCESS_KEY_ID: crypto.randomUUID(),
    AWS_SECRET_ACCESS_KEY: crypto.randomUUID(),
  };
  let engine: Bun.Subprocess | undefined, replica: Bun.Subprocess | undefined;
  let conn: Awaited<ReturnType<typeof connect>> | undefined;
  let db: Database | undefined;
  const ledger = new Map<string, { run: string; status: string; sent: number }>();
  async function boot() {
    engine = Bun.spawn(
      [
        bin,
        "--port",
        "18370",
        "--db",
        path,
        "--poll-ms",
        "10",
        "--sync-mode",
        "full",
        "--retry-base-ms",
        "200",
        "--stale-lease-ms",
        "1500",
        ...(drill ? ["--litestream"] : []),
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    for (let i = 0; ; i++) {
      if (engine.exitCode !== null || i === 100) throw new Error("Engine failed to start");
      try {
        await request("/health");
        break;
      } catch {
        await Bun.sleep(50);
      }
    }
    await request("/api/v1/apps/sync", { url: `${server.url}api/inngest` });
    return engine;
  }
  try {
    let proc = await boot();
    // Keep the worker alive so pending acknowledgements can retry as soon as the engine restarts.
    conn = await connect({ apps: [{ client: worker, functions: [connected] }], pollIntervalMs: 20 });
    db = new Database(path, { readonly: true });
    db.exec("PRAGMA busy_timeout=5000");
    if (drill) {
      const version = Bun.spawnSync([ls, "version"]);
      if (version.exitCode || version.stdout.toString().trim() !== "v0.3.13")
        throw new Error("Use Litestream v0.3.13");
      writeFileSync(
        cfg,
        JSON.stringify({
          dbs: [
            {
              path,
              replicas: [
                {
                  type: "s3",
                  bucket: "vein-soak",
                  path: crypto.randomUUID(),
                  region: "us-east-1",
                  endpoint: "http://127.0.0.1:19090",
                  "force-path-style": true,
                  "sync-interval": "1s",
                },
              ],
            },
          ],
        }),
      );
      replica = Bun.spawn([ls, "replicate", "-config", cfg], {
        env: replicaEnv,
        stdout: "ignore",
        stderr: "ignore",
      });
    }
    // Record the actual run identity immediately after each ACK, before any crash.
    const newRuns = db.query<{ rowid: number; id: string; event_id: string }, [number]>(
      "SELECT rowid,id,event_id FROM runs WHERE rowid > ? ORDER BY rowid",
    );
    let cursor = 0,
      polls = 0,
      crashes = 0;
    const epochs = Math.max(2, Math.ceil(duration / 300000));
    let nextPoll = 0;
    for (let epoch = 0; epoch < epochs; epoch++) {
      const start = Date.now(),
        period = duration / epochs;
      const warmup = Math.min(30000, period / 2);
      // Compare RSS high-water marks to avoid mistaking a GC trough for growth.
      // Compare FD floors under the same load to exclude transient request sockets.
      let warmPeak = 0,
        warmFds = Infinity;
      const measuredFds: number[] = [];
      let nextSample = start;
      const sampleInterval = Math.min(5000, period / 6);
      do {
        const sent = Date.now();
        if (replica && replica.exitCode !== null) throw new Error("Replication stopped");
        if (sent >= nextPoll) {
          await request("/v1/runs");
          nextPoll = sent + 2000;
          polls++;
        }
        const batch = Array.from({ length: waveSize }, (_, i) => {
          const kind =
            ["sleep", "cancel", "connect", "retry"][(ledger.size + i) % Math.max(8, waveSize)] ?? "fast";
          return {
            id: crypto.randomUUID(),
            name: kind === "connect" ? "soak/connect" : "soak/job",
            data: { kind },
          };
        });
        const { ids } = await client.send(batch);
        const rows = newRuns.all(cursor);
        if (rows.length !== ids.length) throw new Error("Expected one run per acknowledged event");
        cursor = rows.at(-1)!.rowid;
        const byEvent = new Map(rows.map((row) => [row.event_id, row.id]));
        for (const [i, id] of ids.entries()) {
          const run = byEvent.get(id);
          if (!run || ledger.has(id)) throw new Error("Missing run or duplicate ACK");
          const cancel = batch[i]!.data.kind === "cancel";
          ledger.set(id, { run, sent, status: cancel ? "CANCELLED" : "COMPLETED" });
          if (cancel) await request(`/v1/runs/${run}/cancel`, {});
        }
        await Bun.sleep(Math.max(0, sent + interval - Date.now()));
        if (Date.now() >= nextSample || Date.now() >= start + period) {
          const m = sample(proc.pid, path);
          console.log({ epoch, events: ledger.size, ...m });
          nextSample = Date.now() + sampleInterval;
          if (Date.now() <= start + warmup || !warmPeak) {
            warmPeak = Math.max(warmPeak, m.rss);
            if (sent >= start + warmup / 3) warmFds = Math.min(warmFds, m.fds);
          } else {
            if (m.rss * 100 >= warmPeak * 115) throw new Error(`RSS growth >= 15% over ${warmPeak} KiB`);
            measuredFds.push(m.fds);
            if (Math.min(...measuredFds.slice(-3)) > warmFds + 2 && measuredFds.length >= 3)
              throw new Error(`Sustained FD growth over ${warmFds} (+2 socket allowance)`);
          }
        }
      } while (Date.now() < start + period);
      if (!Number.isFinite(warmFds) || !measuredFds.length) throw new Error("Insufficient process samples");
      if (Math.min(...measuredFds) > warmFds + 2) throw new Error("FD growth after warmup");
      if (epoch + 1 < epochs) {
        if (replica && !crashes) {
          // A successful shutdown flush alone would not demonstrate live replication.
          const wal = Bun.spawnSync([ls, "wal", "-config", cfg, path], {
            env: replicaEnv,
            timeout: 15000,
            stderr: "ignore",
          });
          if (wal.exitCode || !/^s3\s+\S+\s+\d+/m.test(wal.stdout.toString()))
            throw new Error("No live S3 WAL segments before the first crash");
        }
        proc.kill("SIGKILL");
        await proc.exited;
        if (proc.signalCode !== "SIGKILL") throw new Error("Engine exited before planned crash");
        crashes++;
        proc = await boot();
      }
    }
    const deadline = Date.now() + 30000;
    while (
      db.query("SELECT 1 FROM runs WHERE status NOT IN ('COMPLETED','CANCELLED','FAILED') LIMIT 1").get()
    ) {
      if (Date.now() > deadline) throw new Error("Drain timeout");
      await Bun.sleep(100);
    }
    const latencies: number[] = [];
    const kinds = new Set<string>();
    const runs = db.query<
      { id: string; event_id: string; status: string; ended_at_ms: number; kind: string; attempt: number },
      []
    >(
      "SELECT runs.id,event_id,status,ended_at_ms,attempt,json_extract(data_json,'$.kind') AS kind FROM runs JOIN events ON events.id=runs.event_id AND events.env=runs.env",
    );
    for (const row of runs.all()) {
      const ack = ledger.get(row.event_id);
      if (!ack || ack.run !== row.id || ack.status !== row.status || row.ended_at_ms < ack.sent)
        throw new Error(`Unexpected terminal run: ${JSON.stringify(row)}`);
      if (row.kind === "retry" && row.attempt < 1) throw new Error("Retry was skipped");
      kinds.add(row.kind);
      latencies.push(row.ended_at_ms - ack.sent);
    }
    if (kinds.size !== 5 || latencies.length !== ledger.size || !polls || !crashes)
      throw new Error("Incomplete soak");
    const p99 = latencies.sort((a, b) => a - b)[Math.ceil(latencies.length * 0.99) - 1]!;
    console.log({ acknowledged: ledger.size, polls, crashes, p99 });
    if (p99 >= p99Limit) throw new Error(`p99 >= ${p99Limit}ms`);
    if (db.query("PRAGMA integrity_check").values().flat().join() !== "ok")
      throw new Error("Integrity check failed");
    sample(proc.pid, path);
    if (replica) {
      // Stop writers before the final sync so no fresh checkpoint races the flush.
      await conn.close();
      proc.kill("SIGTERM");
      if ((await proc.exited) !== 0) throw new Error("Engine shutdown failed");
      await Bun.sleep(2000);
      if (replica.exitCode !== null) throw new Error("Litestream died");
      replica.kill("SIGTERM");
      const code = await replica.exited;
      if (code !== 0) throw new Error(`Litestream flush failed (exit ${code})`);
      writeFileSync(
        join(dir, "acks.json"),
        JSON.stringify({ count: ledger.size, events: Object.fromEntries(ledger) }),
      );
    }
  } finally {
    db?.close();
    engine?.kill("SIGKILL");
    replica?.kill("SIGKILL");
    await Promise.all([engine?.exited, replica?.exited, conn?.close()]);
    server.stop(true);
    if (!drill) rmSync(dir, { recursive: true, force: true });
  }
}
await main();
