import {
  hostname,
  loadavg,
  freemem,
  totalmem,
  uptime,
  availableParallelism,
} from "node:os";
import { lstat, readdir, statfs } from "node:fs/promises";
import { digest } from "../route";
import {
  Counters,
  Ring,
  equal,
  signature,
  type Message,
  type Telemetry,
  type Runtime,
} from "../control-plane/telemetry";

export const logs = new Ring(),
  traffic = new Counters();
export function failure(message: Message, id: string, epoch: number) {
  logs.add("host-agent", "error", message, id);
  console.error(message, id, epoch);
}
const diagnostics: [RegExp, Message, "info" | "warn" | "error"][] = [
  [/^vein: FENCED/, "Fenced", "error"],
  [/^vein: lease acquired/, "Lease acquired", "info"],
  [/^vein \d.* listening/, "Listening", "info"],
  [/^vein: (shutdown|graceful shutdown)/, "Shutdown", "info"],
  [/^vein: WARNING: failed to sync/, "Sync failed", "warn"],
  [/^vein: failed to bind/, "Bind failed", "error"],
  [/^vein: failed to open database/, "Database unavailable", "error"],
  [/^vein: WARNING/, "Engine warning", "warn"],
  [/^vein: failed/, "Engine error", "error"],
];
export async function drain(
  stream: ReadableStream<Uint8Array>,
  id: string,
  ring = logs,
) {
  let line = "";
  const emit = () => {
    const hit = diagnostics.find(([pattern]) => pattern.test(line));
    if (line)
      ring.add("engine", hit?.[2] ?? "info", hit?.[1] ?? "Output redacted", id);
    line = "";
  };
  try {
    for await (const chunk of stream) {
      const parts = new TextDecoder().decode(chunk).split("\n");
      for (const [i, part] of parts.entries()) {
        if (i) emit();
        line += part.slice(0, 512 - line.length);
      }
    }
    emit();
  } catch {
    ring.add("engine", "warn", "Stream closed", id);
  }
}

// Read only object metadata, off the lease loop and off the request path.
// A truncated listing cannot establish freshness.
export async function replicaTimes(
  client: Pick<Bun.S3Client, "list">,
  prefix: string,
) {
  const page = await client.list({ prefix });
  if (page.isTruncated || page.nextContinuationToken) throw Error();
  let lastReplica = 0,
    lastSnapshot = 0;
  for (const item of page.contents ?? []) {
    const name = item.key.slice(prefix.length);
    if (!/^000\d\/[a-f0-9]{16}-[a-f0-9]{16}\.ltx$/.test(name)) continue;
    const time = Date.parse(item.lastModified ?? "");
    if (!Number.isFinite(time)) continue;
    lastReplica = Math.max(lastReplica, time);
    if (name.startsWith("0009/")) lastSnapshot = Math.max(lastSnapshot, time);
  }
  return {
    lastReplica: lastReplica || null,
    lastSnapshot: lastSnapshot || null,
  };
}
export function replicaMonitor(prefix: string, client: () => Bun.S3Client) {
  let next = 0,
    pending = false,
    times: Awaited<ReturnType<typeof replicaTimes>> | undefined;
  return () => {
    if (!pending && Date.now() >= next) {
      pending = true;
      void Promise.resolve()
        .then(() => replicaTimes(client(), prefix))
        .then(
          (result) => {
            times = result;
          },
          () => {
            times = undefined;
          },
        )
        .finally(() => {
          next = Date.now() + 60000;
          pending = false;
        });
    }
    if (Date.now() > next + 60000) times = undefined;
    const lastReplica = times?.lastReplica ?? null;
    return {
      lastReplica,
      lastSnapshot: times?.lastSnapshot ?? null,
    };
  };
}
type CellView = {
  id: string;
  epoch: number;
  file: string;
  heartbeat: number;
  serving: boolean;
  suspended: boolean;
  lease: { active(): boolean };
  runtime: () => Pick<
    Runtime,
    "pid" | "replicating" | "lastSnapshot" | "lastReplica"
  >;
};
async function fileStats(file: string) {
  try {
    const s = await lstat(file);
    return s.isFile() ? s : null;
  } catch {
    return null;
  }
}
export async function telemetry(
  req: Request,
  cells: Iterable<CellView>,
  secret = process.env.HOST_TOKEN,
  dir = "/var/lib/vein-cloud",
) {
  const time = req.headers.get("x-ops-time") ?? "";
  if (
    !secret?.trim() ||
    req.method !== "GET" ||
    !/^\d{13}$/.test(time) ||
    Math.abs(Date.now() - Number(time)) > 15000 ||
    !equal(
      signature(await digest(secret), time),
      req.headers.get("x-ops-signature") ?? "",
    )
  )
    return new Response(null, { status: 403 });
  const memory = process.memoryUsage();
  const [disk, fds, rows] = await Promise.all([
    statfs(dir).catch(() => null),
    readdir("/proc/self/fd").then(
      (r) => r.length,
      () => null,
    ),
    Promise.all(
      Array.from(cells, async (cell): Promise<Runtime> => {
        const runtime = cell.runtime();
        const [db, wal] = await Promise.all([
          fileStats(cell.file),
          fileStats(cell.file + "-wal"),
        ]);
        return {
          ...runtime,
          tenantId: cell.id,
          epoch: cell.epoch,
          heartbeat: cell.heartbeat,
          dbBytes: db?.size ?? null,
          walBytes: wal?.size ?? null,
          // File mtimes provide an estimate only, not a transaction watermark.
          lagSeconds:
            runtime.lastReplica && db
              ? Math.max(
                  0,
                  Math.floor(
                    (Math.max(db.mtimeMs, wal?.mtimeMs ?? 0) -
                      runtime.lastReplica) /
                      1000,
                  ),
                )
              : null,
          state: !cell.lease.active()
            ? "fenced"
            : cell.suspended
              ? "suspended"
              : !runtime.pid
                ? "sleeping"
                : cell.serving
                  ? "serving"
                  : "starting",
        };
      }),
    ),
  ]);
  return Response.json(
    {
      ...traffic,
      hostname: hostname(),
      region: process.env.FLY_REGION ?? process.env.REGION ?? "unknown",
      uptime: uptime(),
      load: loadavg(),
      cores: availableParallelism(),
      free: freemem(),
      total: totalmem(),
      rss: memory.rss,
      heap: memory.heapUsed,
      diskFree: disk ? disk.bavail * disk.bsize : null,
      diskTotal: disk ? disk.blocks * disk.bsize : null,
      fds,
      active: rows.filter((c) => c.state === "serving").length,
      cells: rows,
      logs: logs.read(),
    } satisfies Telemetry,
    { headers: { "cache-control": "no-store" } },
  );
}
