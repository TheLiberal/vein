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
import { digest } from "../route";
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
  id: string;
  epoch: number;
  slot: number;
  serving: boolean;
  lease: Lease;
  event: string;
  admin: string;
  ingress: string;
  version: number;
  file: string;
  ceiling: number;
  parked?: Set<string>;
  generation: string;
};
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
  stagedDigest?: string,
) {
  const path = prefix(id, epoch);
  const dir = "/var/lib/vein-cloud/" + path;
  const file = dir + "vein.db";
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
    if (cell?.lease === lease)
      cell.version = Math.max(cell.version, grant.version);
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
  const uid = 60000 + slot;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!existsSync("/run/systemd/system")) {
    await chmod("/var/lib/vein-cloud/tenants", 0o711).catch(() => {});
    await chmod("/var/lib/vein-cloud/tenants/" + id, 0o711).catch(() => {});
  }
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
  cells.set(id, {
    id,
    epoch,
    slot,
    lease,
    event: grant.event,
    admin: grant.admin,
    ingress: grant.ingress,
    version: latest.version,
    serving: false,
    ceiling: Number(secrets.VEIN_MAX_CONCURRENCY),
    generation: uuid(),
    file,
  });
  let unit = unitName(cells.get(id)!);
  const shellArgs = [
    "/bin/sh",
    "-ec",
    Object.keys(secrets)
      .map((k) => "IFS= read -r " + k + " && export " + k + " || exit 1")
      .join("\n") + "\nexec /usr/local/bin/vein --prod --litestream",
  ];
  const launchCmd = () =>
    hasSystemd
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
  let child: Bun.Subprocess | undefined;
  try {
    const launch = () =>
      Bun.spawn(launchCmd(), {
        env: { PATH: process.env.PATH },
        stdin: Buffer.from(Object.values(secrets).join("\n") + "\n"),
        stdout: "ignore",
        stderr: "ignore",
      });
    child = launch();
    let draining = false;
    let rotating: Promise<void> | undefined;
    let rotationFailed = false;
    let retryAt = 0;
    let captured = false;
    let refresh: Promise<any> | undefined;
    let next: any;
    while (
      lease.active() &&
      (child.exitCode === null || (draining && child.exitCode === 0)) &&
      child.signalCode === null &&
      !rotationFailed &&
      !expired(id) &&
      (rotating || (replica.exitCode === null && replica.signalCode === null))
    ) {
      await Bun.sleep(2000);
      if (
        !lease.active() ||
        (process.env.GRANT_URL && Date.now() >= replicaEnv.expires - 15000)
      )
        break;
      try {
        // Change the engine ceiling only after a clean SIGTERM drain. Keep renewing
        // the same lease and running the replica throughout the restart.
        const cell = cells.get(id)!;
        const desired = ceiling(policies.get(id));
        if (captured && ready && !draining) {
          if (desired !== cell.ceiling) cell.parked ??= new Set();
          if (cell.parked && callbacksFinished(file, cell.parked)) {
            if (!lease.active() || expired(id)) break;
            cell.serving = false;
            if (hasSystemd) {
              const signal = Bun.spawn(
                [
                  "systemctl",
                  "kill",
                  "--kill-whom=main",
                  "--signal=TERM",
                  unit,
                ],
                { stdout: "ignore", stderr: "ignore", timeout: 1000 },
              );
              if ((await signal.exited) !== 0) throw Error("signal failed");
            } else child.kill("SIGTERM");
            draining = true;
          }
        }
        if (draining && child.exitCode === 0 && lease.active()) {
          secrets.VEIN_MAX_CONCURRENCY = String(desired);
          cell.ceiling = desired;
          cell.parked = undefined;
          cell.generation = uuid();
          unit = unitName(cell);
          child = launch();
          draining = false;
          ready = false;
        }
        if (!ready) {
          const health = await fetch(
            "http://10.77." + slot + ".2:8288/healthz",
            { signal: AbortSignal.timeout(1000), redirect: "error" },
          ).catch(() => null);
          ready = health?.ok === true;
          if (captured && ready) cell.serving = true;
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
              console.error("Grant refresh failed", id, epoch);
              retryAt = Date.now() + 5000 + Math.random() * 5000;
            })
            .finally(() => {
              refresh = undefined;
            });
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
    if (hasSystemd)
      await Bun.spawn(["systemctl", "stop", unit], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    else if (child) {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
    }
    await stopped;
    if (epoch > 1 && (await Bun.file(pending).exists())) {
      await writeFile(
        retry,
        JSON.stringify([session, ...(await fingerprint())]),
        { mode: 0o600, flush: true },
      );
    }
  }
}
function expired(id: string) {
  return !!policies.get(id)?.archived;
}
function leaseStillHeld(cell: Cell) {
  return cells.get(cell.id) === cell && cell.lease.active();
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
  Bun.serve({
    port: 9092,
    hostname: "0.0.0.0",
    maxRequestBodySize: 131072,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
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
      if (!cell.serving) return new Response(null, { status: 503 });
      const sync = path === "/sync/" + id;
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
      const data = await req.arrayBuffer();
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
        "http://" + ip + ":8288" + (sync ? "/api/v1/apps/sync" : "/e/" + event),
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
      return new Response(null, { status: r.status });
    },
  });
  const used = new Set<number>(),
    started = new Set<string>();
  for (;;) {
    const assignments = await rpc("assignments", {}).catch(() => []);
    for (const policy of assignments) policies.set(policy.tenant, policy);
    for (const {
      tenant,
      epoch,
      staged_digest,
      credential_version,
    } of assignments) {
      const current = cells.get(tenant);
      if (current?.epoch === epoch && current)
        current.version = Math.max(current.version, credential_version);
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
      let slot = 1;
      while (used.has(slot)) slot++;
      if (slot > slots) break;
      started.add(key);
      used.add(slot);
      let claimed = false;
      run(
        tenant,
        epoch,
        slot,
        () => {
          claimed = true;
        },
        staged_digest,
      )
        .catch(() => console.error("Fenced", tenant, epoch))
        .finally(() => {
          used.delete(slot);
          if (!claimed) started.delete(key);
        });
    }
    await Bun.sleep(3000);
  }
}
