import { telemetryPath, type Runtime } from "../control-plane/telemetry";
import {
  drain,
  failure,
  logs,
  replicaMonitor,
  telemetry,
  traffic,
} from "./telemetry";
import { promote, slotCopy, worker } from "./restore-import";
import { importStatus, type ImportRuntime } from "./import";
import type { ImportPolicy } from "../route";
import { importLimit, readBody } from "./body";
import { consoleRequest } from "./console";
import { managementRequest } from "./export";
import {
  Slots,
  drained,
  rolling,
  snapshot,
  idle,
  binary,
  networkBytes,
  sample,
} from "./upgrade";
import { connectLimit, operations } from "../edge-gateway/connect";
import {
  scope,
  streamMessages,
  validName,
  type Subscription,
} from "../edge-gateway/realtime";
import { receipt } from "./receipts";
import { recoverLocal } from "./recover";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  lchown,
  lstat,
  writeFile,
  unlink,
  readFile,
  link,
  rm,
} from "node:fs/promises";
import { prefix, inspect, hash } from "./backup";
import { digest, verifyManagementGrant } from "../route";
import { uuid, isId } from "../control-plane/service";
export class Lease {
  deadline = 0;
  constructor(private now = () => performance.now()) {}
  renew(sent: number) {
    if (this.deadline && this.now() >= this.deadline) throw Error("expired");
    this.deadline = sent + 9000;
    if (!this.active()) throw Error("late grant");
  }
  active() {
    return this.now() < this.deadline;
  }
}
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw Error("missing " + k);
  return v;
};
export async function renewAcross(
  origins: string[],
  call: (origin: string) => Promise<any>,
) {
  return Promise.any(origins.map(call));
}
async function rpc(path: string, body: object) {
  const origins = [env("DIRECTORY")];
  if (path === "renew" && process.env.RENEW_DIRECTORY)
    origins.push(env("RENEW_DIRECTORY"));
  return renewAcross(origins, (url) => authority(url, path, body));
}
async function authority(url: string, path: string, body: object) {
  const origin = new URL(url);
  if (origin.protocol !== "https:") throw Error();
  const r = await fetch(new URL("/" + path, origin), {
    method: "POST",
    headers: {
      authorization: "Bearer " + env("HOST_TOKEN"),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!r.ok) throw Error("authority unavailable");
  return r.json() as any;
}
type Cell = {
  heartbeat: number;
  runtime: () => Pick<
    Runtime,
    "pid" | "replicating" | "lastSnapshot" | "lastReplica"
  >;
  id: string;
  epoch: number;
  slot: number;
  serving: boolean;

  last: number;
  suspended: boolean;
  hobby: boolean;
  desired?: string;
  busy: number;
  wake: boolean;
  lease: Lease;
  event: string;
  admin: string;
  signing: string;
  ingress: string;
  version: number;
  file: string;
  lineage: string;
  ceiling: number;
  importRuntime?: ImportRuntime;
  parked?: Set<string>;
  generation: string;
};
let upgrading = false;
const policies = new Map<
  string,
  {
    epoch: number;
    archived: string | null;
    revision: string | null;
    concurrency: number | null;
    per_minute: number | null;
  }
>();
export function ceiling(policy?: {
  concurrency: number | null;
  per_minute: number | null;
}) {
  return Math.min(policy?.concurrency ?? 300, policy?.per_minute ?? 300);
}
export function unitName(cell: Pick<Cell, "id" | "epoch" | "generation">) {
  return `vein-cloud-${cell.id}-${cell.epoch}-${cell.generation}`;
}
export function parkRun(ids: Set<string>, run: string, max: number) {
  if (!(isId(run) || /^vein_\d{1,20}$/.test(run))) return 400;
  if (ids.size >= max || ids.has(run)) return 429;
  ids.add(run);
  return 202;
}
const cells = new Map<string, Cell>();
export async function credentials(
  id: string,
  epoch: number,
  session: string,
  request: typeof fetch = fetch,
) {
  const path = prefix(id, epoch);
  if (!process.env.GRANT_URL) {
    const map = JSON.parse(env("REPLICAS"));
    return map[path] ?? map["*"];
  }
  const url = new URL(env("GRANT_URL"));
  if (url.protocol !== "https:") throw Error();
  const res = await request(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + env("GRANT_TOKEN"),
      "content-type": "application/json",
    },
    body: JSON.stringify({ id, epoch, session }),
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw Error();
  const grant = (await res.json()) as any;
  if (
    grant.prefix !== path ||
    !grant.AWS_ACCESS_KEY_ID ||
    !grant.AWS_SECRET_ACCESS_KEY ||
    !grant.AWS_SESSION_TOKEN ||
    !Number.isSafeInteger(grant.expires) ||
    grant.expires < Date.now() + 60000
  )
    throw Error();
  return grant;
}
export async function stopReplica(proc: Bun.Subprocess) {
  proc.kill();
  const timer = setTimeout(() => proc.kill("SIGKILL"), 2000);
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}
export async function initialize(
  file: string,
  id: string,
  lineage: string,
  pending: string,
) {
  const temp = pending + ".init-" + uuid();
  try {
    const db = new Database(temp, { create: true });
    try {
      db.run("create table cloud_identity(tenant text,lineage text)");
      db.run("insert into cloud_identity values(?,?)", [id, lineage]);
    } finally {
      db.close();
    }
    await link(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
export async function assignSlot(dir: string, uid: number, assign = lchown) {
  const file = dir + "vein.db";
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = file + suffix;
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1)
        throw Error("unsafe database file");
      await assign(path, uid, uid);
    } catch (error: any) {
      if (!suffix || error.code !== "ENOENT") throw error;
    }
  }
  await assign(dir, uid, uid);
}
// v0.5.0 stops local lease polling on SIGTERM. Close the outbound gate first.
// Only requests held before dispatch may still be RUNNING at shutdown. The
// engine requeues their claims without consuming a retry when closing sockets.
export function callbacksFinished(file: string, parked: ReadonlySet<string>) {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    return db
      .query<{ id: string }, []>("select id from runs where status='RUNNING'")
      .all()
      .every((row) => parked.has(row.id));
  } catch {
    // A busy catalog must not interrupt lease renewal or authorize a restart.
    return false;
  } finally {
    db?.close();
  }
}
async function run(
  id: string,
  epoch: number,
  slot: number,
  acquired: () => void,
  pool: Slots,
  allocation: string,
  stagedDigest?: string,
) {
  const path = prefix(id, epoch);
  const dir = "/var/lib/vein-cloud/" + path;
  const file = dir + "vein.db";
  let safe = true;
  const release = async () => {
    if (!slot) return;
    try {
      const stat = await lstat(dir.slice(0, -1));
      if (!stat.isDirectory()) throw Error("unsafe cell directory");
      await lchown(dir, 0, 0);
      await chmod(dir, 0o700);
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
    pool.release(slot, allocation);
    slot = 0;
  };
  try {
    if (epoch > 1 && !(await Bun.file(file).exists()))
      throw Error("restore required");

    const pending = "/var/lib/vein-cloud/.claim-" + id + "-" + epoch;
    const temp = pending + "." + uuid();
    try {
      await writeFile(temp, uuid() + " " + uuid(), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await link(temp, pending);
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    } finally {
      await rm(temp, { force: true });
    }
    const [session, proof] = (await readFile(pending, "utf8")).split(" "),
      lease = new Lease();
    if (!isId(session) || !isId(proof)) throw Error("bad pending session");
    const retry = pending + ".retry";
    const fingerprint = async () =>
      Promise.all(
        ["", "-shm", "-wal", "-journal"].map(async (suffix) =>
          (await Bun.file(file + suffix).exists()) ? hash(file + suffix) : null,
        ),
      );
    if (epoch > 1) {
      const expected = (await Bun.file(retry).exists())
        ? await readFile(retry, "utf8")
        : JSON.stringify([session, stagedDigest, null, null, null]);
      if (expected !== JSON.stringify([session, ...(await fingerprint())]))
        throw Error("staged database changed");
    }
    let ready = false;
    const heartbeat = async () => {
      const sent = performance.now();
      const grant = await rpc("heartbeat", {
        id,
        epoch,
        session,
        ready,
        pending: proof,
      });
      if (!Number.isSafeInteger(grant.version) || grant.epoch !== epoch)
        throw Error("bad grant");
      lease.renew(sent);
      const cell = cells.get(id);
      if (cell?.lease === lease) {
        cell.heartbeat = Date.now();
        cell.version = Math.max(cell.version, grant.version);
      }
      return grant;
    };
    const grant = await heartbeat();

    let replicaEnv: {
      AWS_ACCESS_KEY_ID: string;
      AWS_SECRET_ACCESS_KEY: string;
      AWS_SESSION_TOKEN?: string;
      expires: number;
    };
    for (;;) {
      try {
        replicaEnv = await credentials(id, epoch, session);
        break;
      } catch {
        if (!lease.active()) throw Error("grant lease expired");
        await Bun.sleep(500);
        try {
          await heartbeat();
        } catch {
          if (!lease.active()) throw Error("fenced");
        }
      }
    }
    if (!replicaEnv?.AWS_ACCESS_KEY_ID || !replicaEnv.AWS_SECRET_ACCESS_KEY)
      throw Error("missing epoch credentials");
    let uid = 60000 + slot;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Slot readers may traverse these parents. Epoch directories stay private.
    await chmod("/var/lib/vein-cloud/tenants", 0o711);
    await chmod("/var/lib/vein-cloud/tenants/" + id, 0o711);
    if (!(await Bun.file(file).exists())) {
      if (epoch !== 1) throw Error("restore required");
      await rpc("bootstrap", { id, session });
      await initialize(file, id, grant.lineage, pending);
    }
    inspect(file, id, grant.lineage);
    await assignSlot(dir, uid);
    const gateway = "http://10.77." + slot + ".1";
    const hasSystemd = existsSync("/run/systemd/system");
    const secrets = {
      VEIN_MAX_CONCURRENCY: String(ceiling(policies.get(id))),
      VEIN_SHUTDOWN_DRAIN_MS: "500",
      VEIN_SIGNING_KEY: grant.signing,
      VEIN_EVENT_KEY: grant.event,
      VEIN_ADMIN_TOKEN: grant.admin,
      VEIN_DB: hasSystemd ? "/var/lib/vein-cloud/cell/vein.db" : file,
      VEIN_CELL_EPOCH: String(epoch),
      VEIN_EXIT_ON_FENCE: "1",
      VEIN_LEASE_URL: gateway + ":9092/" + id,
      VEIN_LEASE_TTL_MS: "3000",
      VEIN_OUTBOUND_PROXY: gateway + ":9090",
    };
    const latest = await heartbeat();
    const replicate = () =>
      Bun.spawn(
        [
          "litestream",
          "replicate",
          "-config",
          import.meta.dir + "/litestream.yml",
        ],
        {
          env: {
            PATH: process.env.PATH,
            AWS_ACCESS_KEY_ID: replicaEnv.AWS_ACCESS_KEY_ID,
            AWS_SECRET_ACCESS_KEY: replicaEnv.AWS_SECRET_ACCESS_KEY,
            AWS_SESSION_TOKEN: replicaEnv.AWS_SESSION_TOKEN,
            DB_PATH: file,
            EPOCH_PREFIX: path.slice(0, -1),
            R2_BUCKET: env("R2_BUCKET"),
            REPLICA_REGION: process.env.REPLICA_REGION ?? "auto",
            R2_ENDPOINT: env("R2_ENDPOINT"),
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
    let replica = replicate();
    let child: Bun.Subprocess | undefined;
    const metadata = replicaMonitor(
      path,
      () =>
        new Bun.S3Client({
          endpoint: env("R2_ENDPOINT"),
          bucket: env("R2_BUCKET"),
          region: process.env.REPLICA_REGION ?? "auto",
          accessKeyId: replicaEnv.AWS_ACCESS_KEY_ID,
          secretAccessKey: replicaEnv.AWS_SECRET_ACCESS_KEY,
          sessionToken: replicaEnv.AWS_SESSION_TOKEN,
        }),
    );
    cells.set(id, {
      heartbeat: Date.now(),
      runtime: () => ({
        pid:
          child && child.exitCode === null && child.signalCode === null
            ? child.pid
            : null,
        replicating: replica.exitCode === null && replica.signalCode === null,
        ...metadata(),
      }),
      id,
      epoch,
      slot,
      lease,
      event: grant.event,
      admin: grant.admin,
      signing: grant.signing,
      generation: uuid(),
      ceiling: ceiling(policies.get(id)),
      ingress: grant.ingress,
      version: latest.version,
      serving: false,
      last: Date.now(),
      hobby: false,
      suspended: false,
      wake: false,
      busy: 0,
      file,
      lineage: grant.lineage,
    });
    let unit = unitName(cells.get(id)!);
    const cell = cells.get(id)!;
    let engine = "/usr/local/bin/vein",
      attempted = "",
      retryVersionAt = 0;
    const launch = (path: string) => {
      if (!lease.active()) throw Error("fenced");
      const shellArgs = [
        "/bin/sh",
        "-ec",
        Object.keys(secrets)
          .map((k) => "IFS= read -r " + k + " && export " + k + " || exit 1")
          .join("\n") +
          "\nexec " +
          path +
          " --prod --litestream",
      ];
      const launchCmd = hasSystemd
        ? [
            "systemd-run",
            "--wait",
            "--pipe",
            "--collect",
            "--unit=" + unit,
            "--uid=" + uid,
            "--gid=" + uid,
            ...[
              "NetworkNamespacePath=/run/netns/vein-cloud-" + slot,
              "MemoryMax=128M",
              "CPUQuota=50%",
              "IOWeight=50",
              "TasksMax=64",
              "NoNewPrivileges=yes",
              "ProtectSystem=strict",
              "ProtectHome=yes",
              "PrivateTmp=yes",
              "PrivateDevices=yes",
              "ProtectProc=invisible",
              "RestrictAddressFamilies=AF_INET",
              "TemporaryFileSystem=/var/lib/vein-cloud:ro",
              "BindPaths=" + dir + ":/var/lib/vein-cloud/cell",
              "UMask=0077",
              "LimitCORE=0",
              "CapabilityBoundingSet=",
              "InaccessiblePaths=/run",
            ].map((p) => "--property=" + p),
            ...shellArgs,
          ]
        : [
            "ip",
            "netns",
            "exec",
            "vein-cloud-" + slot,
            "setpriv",
            "--reuid=" + uid,
            "--regid=" + uid,
            "--clear-groups",
            "--no-new-privs",
            ...shellArgs,
          ];
      const processHandle = Bun.spawn(launchCmd, {
        env: { PATH: process.env.PATH },
        stdin: Buffer.from(Object.values(secrets).join("\n") + "\n"),
        stdout: "pipe",
        stderr: "pipe",
      });
      logs.add("host-agent", "info", "Engine launched", id);
      void drain(processHandle.stdout, id);
      void drain(processHandle.stderr, id);
      void processHandle.exited.then((code) =>
        logs.add("host-agent", code ? "error" : "info", "Engine stopped", id),
      );
      return processHandle;
    };
    const stop = async () => {
      const proc = child;
      if (!proc) return;
      if (proc.exitCode === null && proc.signalCode === null) {
        if (hasSystemd) {
          const result = await Bun.spawn(["systemctl", "stop", unit], {
            stdout: "ignore",
            stderr: "ignore",
          }).exited;
          if (result && proc.exitCode === null && proc.signalCode === null)
            throw Error("stop failed");
        } else {
          proc.kill("SIGTERM");
          const timer = setTimeout(() => proc.kill("SIGKILL"), 30000);
          try {
            await proc.exited;
          } finally {
            clearTimeout(timer);
          }
        }
      }
      await proc.exited;
      child = undefined;
    };
    const runtime = {
      active: () => lease.active() && cells.get(id) === cell && !expired(id),
      stop,
      snapshot: () => snapshot(file, pending + ".snapshot", uid),
      start: async (path: string) => {
        if (expired(id)) throw Error("archived");
        cell.generation = uuid();
        unit = unitName(cell);
        cell.ceiling = ceiling(policies.get(id));
        secrets.VEIN_MAX_CONCURRENCY = String(cell.ceiling);
        cell.parked = undefined;
        child = launch(path);
      },
      healthy: async () => {
        for (
          let i = 0;
          i < 20 &&
          lease.active() &&
          child &&
          child.exitCode === null &&
          child.signalCode === null;
          i++
        ) {
          await Bun.sleep(250);
          const health = await fetch(
            "http://10.77." + slot + ".2:8288/healthz",
            {
              signal: AbortSignal.timeout(500),
              redirect: "error",
            },
          ).catch(() => null);
          if (health?.ok) return true;
        }
        return false;
      },
    };
    let transition: Promise<void> | undefined,
      failed = false,
      measuring = false,
      bytes = 0,
      lastSample = 0,
      lastIdleCheck = 0;
    const available = () => runtime.active() && !cell.suspended;
    const backup = pending + ".pre-import";
    cell.importRuntime = {
      path: pending + ".upload",
      async activate() {
        if (transition || !available() || !cell.serving) throw Error("busy");
        cell.busy++;
        try {
          await worker(file, "", "activate", uid, available);
        } finally {
          cell.busy--;
        }
      },
      async install(source, replace) {
        if (transition || !available() || !cell.serving) throw Error("busy");
        let ok = false;
        const task = slotCopy(source, uid, async (input) => {
          await worker(file, input, "validate", uid, available);
          const deadline = Date.now() + 120000;
          cell.parked = new Set();
          let stopping = false;
          try {
            // Park new dispatch while existing Connect workers can still finish.
            while (!(await drained(file, uid, cell.parked))) {
              if (!available() || Date.now() > deadline)
                throw Error("drain failed");
              await Bun.sleep(200);
            }
            cell.serving = false;
            while (cell.busy || measuring) {
              if (!available() || Date.now() > deadline) throw Error("busy");
              await Bun.sleep(100);
            }
            stopping = true;
            ok = await promote(
              {
                ...runtime,
                active: available,
                snapshot: () => snapshot(file, backup, uid, 3600000),
              },
              engine,
              replace,
              (mode) =>
                mode === "rollback"
                  ? slotCopy(backup, uid, (copy) =>
                      worker(file, copy, mode, uid, available),
                    )
                  : worker(file, input, mode, uid, available),
            );
          } catch (error) {
            if (stopping) failed = true;
            throw error;
          } finally {
            cell.parked = undefined;
            cell.serving = !failed && available();
          }
        });
        transition = task
          .catch(() => {})
          .finally(() => {
            transition = undefined;
          });
        await task;
        return ok;
      },
    };
    const transitionTo = async () => {
      lastIdleCheck = Date.now();

      cell.serving = false;
      while (cell.busy && lease.active()) await Bun.sleep(50);
      if (!lease.active()) throw Error("fenced");
      if (!child) {
        const nextSlot = pool.take(allocation);
        if (!nextSlot) return;
        cell.slot = slot = nextSlot;
        uid = 60000 + slot;
        await assignSlot(dir, uid);
        secrets.VEIN_LEASE_URL = "http://10.77." + slot + ".1:9092/" + id;
        secrets.VEIN_OUTBOUND_PROXY = "http://10.77." + slot + ".1:9090";
        bytes = await networkBytes(slot);
        await runtime.start(engine);
        if (!(await runtime.healthy())) throw Error("wake failed");
        cell.last = Date.now();
        cell.wake = false;
      } else if (
        cell.suspended ||
        (cell.hobby &&
          Date.now() - cell.last > 900000 &&
          (await idle(file, uid)))
      ) {
        await stop();
        // Check again after drain. A run may have been enqueued during shutdown.
        if (cell.suspended || (await idle(file, uid))) {
          await release();
          cell.slot = slot = 0;
          return;
        }
        await runtime.start(engine);
        if (!(await runtime.healthy())) throw Error("restart failed");
      } else if (cell.ceiling !== ceiling(policies.get(id))) {
        await stop();
        await runtime.start(engine);
        if (!(await runtime.healthy())) throw Error("policy restart failed");
      } else if (
        cell.desired &&
        cell.desired !== attempted &&
        Date.now() >= retryVersionAt &&
        !upgrading
      ) {
        upgrading = true;
        attempted = cell.desired;
        try {
          const requested = attempted;
          const target = await binary(attempted).catch(() => null);
          if (target) {
            engine = await rolling(runtime, engine, target);
            if (engine !== target) failure("Upgrade rolled back", id, epoch);
          } else {
            attempted = "";
            retryVersionAt = Date.now() + 60000;
            failure("Unavailable release", id, epoch);
          }
          await rpc("upgrade-status", {
            id,
            epoch,
            version: requested,
            actual:
              engine === "/usr/local/bin/vein"
                ? "bundled"
                : engine.split("/").at(-2),
            ok: engine === target,
          }).catch(() => {});
        } finally {
          upgrading = false;
        }
      }
      cell.parked = undefined;
      cell.serving = lease.active() && !cell.suspended;
    };
    try {
      child = launch(engine);
      bytes = await networkBytes(slot).catch(() => 0);
      let rotating: Promise<void> | undefined;
      let rotationFailed = false;
      let retryAt = 0;
      let captured = false;
      let refresh: Promise<any> | undefined;
      let next: any;
      while (
        lease.active() &&
        !failed &&
        !expired(id) &&
        (transition ||
          !child ||
          (child.exitCode === null && child.signalCode === null)) &&
        !rotationFailed &&
        (rotating || (replica.exitCode === null && replica.signalCode === null))
      ) {
        await Bun.sleep(2000);
        if (
          !lease.active() ||
          (process.env.GRANT_URL && Date.now() >= replicaEnv.expires - 15000)
        )
          break;
        try {
          if (!ready) {
            const health = await fetch(
              "http://10.77." + slot + ".2:8288/healthz",
              { signal: AbortSignal.timeout(1000), redirect: "error" },
            );
            ready = health.ok;
          }
          if (!captured) {
            await heartbeat();
            if (ready) {
              await unlink(pending);
              captured = true;
              acquired();
              cells.get(id)!.serving = true;
              await rm(retry, { force: true });
            }
          } else {
            const sent = performance.now();
            const result = await rpc("renew", { id, epoch, session });
            if (result.epoch !== epoch) throw Error();
            lease.renew(sent);
            cell.heartbeat = Date.now();
          }
          if (
            process.env.GRANT_URL &&
            Date.now() > replicaEnv.expires - 450000 &&
            Date.now() > retryAt &&
            !refresh &&
            !next &&
            !rotating
          ) {
            refresh = credentials(id, epoch, session)
              .then((g) => {
                next = g;
              })
              .catch(() => {
                failure("Grant refresh failed", id, epoch);
                retryAt = Date.now() + 5000 + Math.random() * 5000;
              })
              .finally(() => {
                refresh = undefined;
              });
          }
          if (captured && !transition && !measuring) {
            if (
              (child &&
                (cell.suspended ||
                  cell.ceiling !== ceiling(policies.get(id)) ||
                  (cell.hobby &&
                    Date.now() - cell.last > 900000 &&
                    Date.now() - lastIdleCheck > 60000) ||
                  (cell.desired &&
                    cell.desired !== attempted &&
                    Date.now() >= retryVersionAt &&
                    !upgrading))) ||
              (!child && !cell.suspended && (cell.wake || !cell.hobby))
            ) {
              transition = (async () => {
                if (
                  child &&
                  !cell.suspended &&
                  (cell.ceiling !== ceiling(policies.get(id)) ||
                    (cell.desired && cell.desired !== attempted))
                ) {
                  cell.parked ??= new Set();
                  while (
                    runtime.active() &&
                    !cell.suspended &&
                    !(await drained(file, uid, cell.parked))
                  )
                    await Bun.sleep(500);
                  if (!runtime.active()) throw Error("fenced");
                }
                await transitionTo();
              })()
                .catch(() => {
                  failed = true;
                })
                .finally(() => {
                  transition = undefined;
                });
            } else if (child && Date.now() - lastSample > 60000) {
              lastSample = Date.now();
              measuring = true;
              void networkBytes(slot)
                .then(async (total) => {
                  const delta = Math.max(0, total - bytes);
                  bytes = total;
                  await sample(
                    file,
                    id,
                    epoch,
                    delta,
                    (b) => rpc("usage", b),
                    pending + ".usage",
                    uid,
                  );
                })
                .catch(() => failure("Usage sample failed", id, epoch))
                .finally(() => {
                  measuring = false;
                });
            }
          }
          if (next && !rotating) {
            const old = replica;
            rotating = stopReplica(old)
              .then(() => {
                if (!lease.active() || cells.get(id)?.lease !== lease) return;
                replicaEnv = next;
                next = undefined;
                replica = replicate();
              })
              .catch(() => {
                rotationFailed = true;
              })
              .finally(() => {
                rotating = undefined;
              });
          }
        } catch {
          /* Local lease expires independently. */
        }
      }
    } finally {
      cells.delete(id);
      policies.delete(id);
      const stopped = stopReplica(replica);
      await transition;
      while (cell.busy || measuring) await Bun.sleep(50);
      safe = false;
      await stop();
      safe = true;
      await stopped;
      if (epoch > 1 && (await Bun.file(pending).exists())) {
        await writeFile(
          retry,
          JSON.stringify([session, ...(await fingerprint())]),
          { mode: 0o600, flush: true },
        );
      }
    }
  } finally {
    if (safe) await release();
  }
}
function expired(id: string) {
  return !!policies.get(id)?.archived;
}
function leaseStillHeld(cell: Cell) {
  return cells.get(cell.id) === cell && cell.lease.active();
}
type Session = {
  active: () => boolean;
  call: (path: string, data?: unknown) => Promise<Response>;
  grant?: Subscription & { after: number };
  busy?: boolean;
  timer?: ReturnType<typeof setInterval>;
};
export const sockets: Bun.WebSocketHandler<Session> = {
  maxPayloadLength: connectLimit + 1024,
  backpressureLimit: 1048576,
  closeOnBackpressureLimit: true,
  open(ws) {
    const { active, grant, call } = ws.data;
    const close = () => ws.close(1012, "Reconnect");
    ws.data.timer = setInterval(() => {
      if (!active()) close();
    }, 500);
    if (grant)
      void streamMessages(
        grant,
        grant.after,
        () => ws.readyState === 1 && active(),
        call,
        (row) => {
          if (ws.send(JSON.stringify(row)) === 0) throw Error();
        },
      ).then(close, close);
  },
  close(ws) {
    clearInterval(ws.data.timer);
  },
  async message(ws, raw) {
    const session = ws.data;
    if (session.grant || session.busy || typeof raw !== "string")
      return ws.close(1008);
    session.busy = true;
    try {
      const { op, body } = JSON.parse(raw);
      if (
        !["poll", "ack", "register"].includes(op) ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        (op === "register" && body.url !== "connect://")
      )
        return ws.close(1008);
      const response = await session.call(
        op === "register" ? "/fn/register" : "/v1/connect/" + op,
        body,
      );
      const result = await response.json();
      if (!session.active() || response.status >= 500)
        return ws.close(1012, "Reconnect");
      if (
        ws.send(
          JSON.stringify({ op, status: response.status, body: result }),
        ) === 0
      )
        ws.close(1013);
    } catch {
      ws.close(1012, "Reconnect");
    } finally {
      session.busy = false;
    }
  },
};

export async function sessionRequest(
  req: Request,
  server: Pick<Bun.Server<Session>, "upgrade">,
  cell: Pick<
    Cell,
    "id" | "epoch" | "version" | "ingress" | "signing" | "parked"
  >,
  held: () => boolean,
  origin: string,
) {
  const path = new URL(req.url).pathname.slice(0, -cell.id.length - 1);
  const subscribe = path === "/realtime/subscribe",
    mint = path === "/realtime/token",
    connect = path === "/v1/connect";
  const ws = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  const fail = (status: number) => new Response(null, { status });
  if (
    !(subscribe || mint || connect || Object.hasOwn(operations, path)) ||
    req.method !==
      (subscribe || connect
        ? "GET"
        : mint
          ? "POST"
          : operations[path as keyof typeof operations]) ||
    (ws && !subscribe && !connect) ||
    (connect && !ws)
  )
    return fail(403);
  const { epoch, version } = cell;
  if (
    (await digest(req.headers.get("authorization") ?? "")) !==
    (await digest("Bearer " + cell.ingress))
  )
    return fail(403);
  if (
    req.headers.get("x-vein-cell-epoch") !== String(epoch) ||
    req.headers.get("x-vein-credential-version") !== String(version)
  )
    return fail(412);
  const env = req.headers.get("x-inngest-env") ?? "prod";
  if (!validName(env)) return fail(400);
  let grant: Session["grant"];
  if (subscribe) {
    const value = JSON.parse(req.headers.get("x-vein-subscription") ?? "null");
    if (
      !value ||
      value.tenant !== cell.id ||
      value.epoch !== epoch ||
      value.version !== version ||
      value.env !== env ||
      !Number.isSafeInteger(value.after) ||
      value.after < 0 ||
      // Allow 5s of positive edge clock skew without extending signed expiry.
      !Number.isSafeInteger(value.expires) ||
      !(value.expires > Date.now() && value.expires <= Date.now() + 65000)
    )
      return fail(403);
    grant = { ...value, ...scope(value) };
  } else if (
    req.headers.get("x-vein-signing-digest") !== (await digest(cell.signing))
  )
    return fail(401);
  const active = () =>
    held() &&
    cell.version === version &&
    (!grant || grant.expires > Date.now());
  if (!active()) return fail(503);
  if (mint) return fail(204);
  const call: Session["call"] = async (endpoint, data) => {
    if (!active()) throw Error();
    if (cell.parked && endpoint === "/v1/connect/poll")
      return Response.json({ runs: [], repoll: true });
    const tooLarge = () =>
      Response.json({ error: "Request body exceeds 1 MiB" }, { status: 413 });
    const body = data === undefined ? undefined : JSON.stringify(data);
    if (body && Buffer.byteLength(body) > connectLimit) return tooLarge();
    const response = await fetch(origin + endpoint, {
      method:
        data === undefined
          ? "GET"
          : operations[endpoint as keyof typeof operations],
      headers: {
        authorization: "Bearer " + cell.signing,
        "x-inngest-env": env,
        "x-vein-cell-epoch": String(epoch),
        "content-type": "application/json",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    // Blood's HTTP parser can reject the body before the epoch middleware.
    // Forward only the status, never an unfenced response body.
    const observed = response.headers.get("x-vein-cell-epoch");
    if (active() && response.status === 413 && observed === null) {
      await response.body?.cancel();
      return tooLarge();
    }
    if (!active() || observed !== String(epoch)) {
      await response.body?.cancel();
      throw Error();
    }
    return response;
  };
  if (ws) {
    const headers =
      req.headers.get("sec-websocket-protocol") === "vein"
        ? { "sec-websocket-protocol": "vein" }
        : undefined;
    if (server.upgrade(req, { data: { call, active, grant }, headers })) return;
    return fail(400);
  }
  if (grant) {
    const subscription = grant;
    let cancelled = false;
    let heartbeat: ReturnType<typeof setInterval>;
    const cancel = () => {
      cancelled = true;
      clearInterval(heartbeat);
    };
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const send = (s: string) => {
            if ((controller.desiredSize ?? 0) <= 0) throw Error();
            controller.enqueue(encoder.encode(s));
          };
          send("retry: 1000\n\n");
          const finish = () => {
            if (cancelled) return;
            cancel();
            if (controller.desiredSize !== null) controller.close();
          };
          heartbeat = setInterval(() => {
            if (cancelled) return;
            if (!active()) return finish();
            try {
              send(": keepalive\n\n");
            } catch {
              finish();
            }
          }, 10000);
          void streamMessages(
            subscription,
            subscription.after,
            () => !cancelled && active(),
            call,
            (row) =>
              send("id: " + row.id + "\ndata: " + JSON.stringify(row) + "\n\n"),
          ).then(finish, finish);
        },
        cancel,
      },
      { highWaterMark: 1048576, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      },
    });
  }
  try {
    const payload = await readBody(req, connectLimit);
    if (!payload) return new Response(null, {status:413});
    const data = await new Response(payload).json().catch(() => null);
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      (path === "/fn/register" && data.url !== "connect://")
    )
      return fail(400);
    const response = await call(path, data);
    const body = await response.arrayBuffer();
    return active()
      ? new Response(body, { status: response.status })
      : fail(503);
  } catch {
    return fail(503);
  }
}

function monitored(
  dispatch: (
    req: Request,
    server: Bun.Server<Session>,
  ) => Promise<Response | undefined>,
) {
  return async (req: Request, server: Bun.Server<Session>) => {
    if (new URL(req.url).pathname === telemetryPath)
      return telemetry(req, cells.values());
    try {
      const response = await dispatch(req, server);
      traffic.record(response?.status ?? 101);
      return response;
    } catch (error) {
      traffic.record(500);
      throw error;
    }
  };
}
if (import.meta.main && process.argv[2] === "stage") {
  const id = env("TENANT"),
    epoch = Number(env("EPOCH")),
    lineage = env("LINEAGE");
  const file = "/var/lib/vein-cloud/" + prefix(id, epoch + 1) + "vein.db";
  if (process.argv[3] === "--local") {
    await rpc("recovery", { id, epoch });
    await mkdir("/var/lib/vein-cloud/" + prefix(id, epoch + 1), {
      recursive: true,
      mode: 0o700,
    });
    await recoverLocal(
      "/var/lib/vein-cloud/" + prefix(id, epoch) + "vein.db",
      file,
      id,
      lineage,
    );
  }
  inspect(file, id, lineage);
  await rpc("staged", { id, epoch, lineage, sha: await hash(file) });
} else if (import.meta.main) {
  logs.add("host-agent", "info", "Agent started");
  const slots = Number(env("SLOTS"));
  if (!Number.isInteger(slots) || slots < 1 || slots > 254) throw Error();
  // Only the local egress proxy can resolve a namespace address to its active assignment.
  Bun.serve({
    hostname: "127.0.0.1",
    port: 9093,
    fetch(req) {
      const ip = new URL(req.url).pathname.slice(1);
      const cell = Array.from(cells.values()).find(
        (c) => ip === "10.77." + c.slot + ".2",
      );
      const policy = cell && policies.get(cell.id);
      if (
        !cell ||
        !leaseStillHeld(cell) ||
        expired(cell.id) ||
        policy?.epoch !== cell.epoch
      )
        return new Response(null, { status: 403 });
      const run = req.headers.get("x-inngest-run-id");
      if (cell.parked && run) {
        return new Response(null, {
          status: parkRun(cell.parked, run, cell.ceiling),
        });
      }
      // During a drain the running engine can still have its old fan-out in flight.
      return Response.json({
        ...policy,
        generation: cell.generation,
        concurrency: Math.max(cell.ceiling, policy.concurrency ?? 300),
        per_minute: Math.max(cell.ceiling, policy.per_minute ?? 300),
      });
    },
  });
  Bun.serve<Session>({
    websocket: sockets,
    idleTimeout: 30,
    port: 9092,
    hostname: "0.0.0.0",
    maxRequestBodySize: importLimit,
    fetch: monitored(async (req, server) => {

      const url = new URL(req.url);
      const path = url.pathname;

      const manageMatch = /^\/manage\/([a-f0-9-]{36})(\/.*)$/.exec(path);
      if (manageMatch) {
        const [, manageId, subPath] = manageMatch;
        const cell = cells.get(manageId);
        if (!cell?.lease.active() || expired(cell.id))
          return new Response(null, { status: 503 });
        if (req.headers.get("x-vein-cell-epoch") !== String(cell.epoch))
          return new Response(null, { status: 421 });
        if (!leaseStillHeld(cell)) return new Response(null, { status: 503 });
        cell.last = Date.now();
        if ((!cell.serving || cell.suspended) && subPath !== "/v1/snapshot/status") {
          cell.wake = true;
          return new Response(null, { status: 503 });
        }
        const rawBearer = /^Bearer (\S+)$/.exec(
          req.headers.get("authorization") ?? "",
        )?.[1];
        if (!rawBearer) return new Response(null, { status: 401 });
        const claims: { importPolicy?: ImportPolicy } = {};
        const scope = await verifyManagementGrant(
          rawBearer,
          cell.id,
          cell.epoch,
          cell.admin,
          claims,
        );
        if (!scope) return new Response(null, { status: 403 });
        if (
          subPath === "/v1/snapshot/status" &&
          scope === "owner" &&
          claims.importPolicy?.action === "status"
        )
          return importStatus(cell.id, claims.importPolicy.operation);
        server.timeout(req, subPath === "/v1/snapshot/import" ? 60 : 0);
        const slot = cell.slot;
        const ip = "10.77." + slot + ".2";
        const generation = cell.generation;
        const rewritten = new Request(url.origin + subPath + url.search, req);
        return managementRequest(rewritten, async (_digest, tenant) =>
          tenant === cell.id
            ? {
                tenant: cell.id,
                scope,
                importRuntime:cell.importRuntime,
                importPolicy:claims.importPolicy,
                file: cell.file,
                lineage: cell.lineage,
                active: () =>
                  cell.serving &&
                  !cell.suspended &&
                  !expired(cell.id) &&
                  generation === cell.generation &&
                  slot === cell.slot &&
                  leaseStillHeld(cell),
                dispatch: async (p, init) => {
                  const targetPath = p.startsWith("/e/cloud")
                    ? "/e/" + cell.event + p.slice(8)
                    : p;
                  const headers = new Headers(init.headers);
                  headers.set("Authorization", "Bearer " + cell.admin);
                  headers.set("X-Vein-Cell-Epoch", String(cell.epoch));
                  cell.busy++;
                  try {
                    return await fetch("http://" + ip + ":8288" + targetPath, {
                      ...init,
                      headers,
                    });
                  } finally {
                    cell.busy--;
                  }
                },
              }
            : undefined,
        );
      }
      const cell = cells.get(path.split("/").at(-1)!);
      if (!cell?.lease.active() || expired(cell.id))
        return new Response(null, { status: 503 });
      const { id, slot, epoch, event } = cell;
      const ip = "10.77." + slot + ".2";
      if (
        req.method === "GET" &&
        path === "/" + id &&
        server.requestIP(req)?.address === ip
      )
        return new Response(null, {
          headers: { "X-Vein-Cell-Epoch": String(epoch) },
        });

      const inspect = path === "/inspect/" + id,
        replay = path === "/replay/" + id;
      const consoleRoute = path === "/console/" + id;
      const sync = path === "/sync/" + id || inspect || replay || consoleRoute;
      if (!sync && path !== "/ingest/" + id) {
        const generation = cell.generation;
        return sessionRequest(
          req,
          server,
          cell,
          () => {
            if (
              !leaseStillHeld(cell) ||
              cell.suspended ||
              generation !== cell.generation
            )
              return false;
            cell.last = Date.now();
            if (!cell.serving || slot !== cell.slot) {
              cell.wake = true;
              return false;
            }
            return true;
          },
          "http://" + ip + ":8288",
        );
      }
      if (
        req.method !== "POST" ||
        (!sync && path !== "/ingest/" + id) ||
        (await digest(req.headers.get("authorization") ?? "")) !==
          (await digest("Bearer " + (sync ? cell.admin : cell.ingress)))
      )
        return new Response(null, { status: 403 });
      if (req.headers.get("x-vein-cell-epoch") !== String(epoch))
        return new Response(null, { status: 421 });
      if (
        sync &&
        req.headers.has("x-vein-revision") &&
        req.headers.get("x-vein-revision") !== policies.get(id)?.revision
      )
        return new Response(null, { status: 425 });
      if (!leaseStillHeld(cell) || slot !== cell.slot)
        return new Response(null, { status: 503 });
      cell.last = Date.now();
      if (!cell.serving || cell.suspended) {
        cell.wake = true;
        return new Response(null, { status: 503 });
      }
      const generation = cell.generation;
      cell.busy++;
      try {
        const payload = await readBody(req, 131072);
        if (!payload)
          return new Response(null, { status: 413 });
        const data = Uint8Array.from(payload).buffer;
        if (consoleRoute) {
          // Keep the cell busy until the console operation finishes, including
          // its final lease check and any dispatch wakeup.
          return await consoleRequest(
            data,
            cell,
            () =>
              cell.serving &&
              !cell.suspended &&
              !expired(id) &&
              generation === cell.generation &&
              slot === cell.slot &&
              leaseStillHeld(cell),
          );
        }
        if (inspect || replay) {
          const { run } = JSON.parse(new TextDecoder().decode(data));
          if (
            !leaseStillHeld(cell) ||
            typeof run !== "string" ||
            !/^[\w-]{1,128}$/.test(run)
          )
            return new Response(null, { status: 400 });
          const res = await fetch(
            "http://" + ip + ":8288/v1/runs/" + run + (replay ? "/replay" : ""),
            {
              method: inspect ? "GET" : "POST",
              headers: {
                authorization: "Bearer " + cell.admin,
                "x-vein-cell-epoch": String(epoch),
              },
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            },
          );
          return new Response(await res.arrayBuffer(), { status: res.status });
        }
        if (!leaseStillHeld(cell)) return new Response(null, { status: 503 });
        if (
          !sync &&
          req.headers.get("x-vein-credential-version") !== String(cell.version)
        )
          return new Response(null, { status: 412 });
        const seq = Number(req.headers.get("x-vein-journal-seq"));
        const previous = Number(
          req.headers.get("x-vein-journal-previous") ?? seq - 1,
        );
        const raw = new TextDecoder().decode(data);
        const eventId = sync ? "" : JSON.parse(raw).id;
        const bodyHash = await digest(raw);
        if (!sync) {
          if (!eventId || typeof eventId !== "string")
            return new Response(null, { status: 400 });
          const seen = receipt(
            cell.file,
            eventId,
            bodyHash,
            seq,
            false,
            previous,
          );
          if (seen !== "pending")
            return new Response(null, {
              status: seen === "conflict" ? 422 : 200,
            });
        }
        if (!leaseStillHeld(cell)) return new Response(null, { status: 503 });
        const r = await fetch(
          "http://" +
            ip +
            ":8288" +
            (sync ? "/api/v1/apps/sync" : "/e/" + event),
          {
            method: "POST",
            body: data,
            headers: {
              "content-type": "application/json",
              "x-vein-cell-epoch": String(epoch),
              ...(sync ? { authorization: "Bearer " + cell.admin } : {}),
            },
            redirect: "error",
            signal: AbortSignal.timeout(sync ? 14000 : 2500),
          },
        );
        if (!sync && r.ok && leaseStillHeld(cell))
          receipt(cell.file, eventId, bodyHash, seq, true, previous);
        if (sync) {
          const text = await r.text().catch(() => "");
          return new Response(text || null, {
            status: r.status,
            headers: text ? { "content-type": "application/json" } : undefined,
          });
        }
        return new Response(null, { status: r.status });
      } finally {
        cell.busy--;
      }
    }),
  });
  const pool = new Slots(slots),
    started = new Set<string>();
  for (;;) {
    const assignments = await rpc("assignments", {}).catch(() => {
      logs.add("host-agent", "warn", "Assignments unavailable");
      return [];
    });
    for (const policy of assignments) policies.set(policy.tenant, policy);
    for (const {
      tenant,
      epoch,
      staged_digest,
      credential_version,
      hobby,
      suspended,
      desired_version,
    } of assignments) {
      const current = cells.get(tenant);
      if (current?.epoch === epoch && current) {
        current.version = Math.max(current.version, credential_version);
        if (current.suspended && !suspended) current.wake = true;
        current.suspended = suspended;
        current.hobby = hobby;
        current.desired = desired_version;
      }
      if (suspended) continue;
      const key = prefix(tenant, epoch);
      if (
        expired(tenant) ||
        started.has(key) ||
        cells.has(tenant) ||
        (!process.env.GRANT_URL &&
          !(
            JSON.parse(env("REPLICAS"))[key] ?? JSON.parse(env("REPLICAS"))["*"]
          ))
      )
        continue;
      const allocation = uuid();
      const slot = pool.take(allocation);
      if (!slot) continue;
      started.add(key);

      let claimed = false;
      run(
        tenant,
        epoch,
        slot,
        () => {
          claimed = true;
        },
        pool,
        allocation,
        staged_digest,
      )
        .catch(() => failure("Fenced", tenant, epoch))
        .finally(() => {
          if (!claimed) started.delete(key);
        });
    }
    await Bun.sleep(3000);
  }
}
