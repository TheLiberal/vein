import { receipt } from "./receipts";
import { recoverLocal } from "./recover";
import { Database } from "bun:sqlite";
import { mkdir, chown } from "node:fs/promises";
import { prefix, inspect, hash } from "./backup";
import { digest } from "../route";
import { uuid } from "../control-plane/service";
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
async function rpc(path: string, body: object) {
  const origin = new URL(env("DIRECTORY"));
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
  lease: Lease;
  event: string;
  admin: string;
  ingress: string;
  version: number;
  file: string;
};
const cells = new Map<string, Cell>();
async function credentials(path: string) {
  if (!process.env.GRANT_URL) return JSON.parse(env("REPLICAS"))[path];
  const url = new URL(env("GRANT_URL"));
  if (url.protocol !== "https:") throw Error();
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + env("GRANT_TOKEN"),
      "content-type": "application/json",
    },
    body: JSON.stringify({ prefix: path }),
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw Error();
  const grant = (await res.json()) as any;
  if (grant.prefix !== path) throw Error();
  return grant;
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
  const replicaEnv = await credentials(path);
  if (!replicaEnv?.AWS_ACCESS_KEY_ID || !replicaEnv.AWS_SECRET_ACCESS_KEY)
    throw Error("missing epoch credentials");
  if (epoch > 1 && !(await Bun.file(file).exists()))
    throw Error("restore required");
  if (epoch > 1 && (await hash(file)) !== stagedDigest)
    throw Error("staged database changed");
  const session = uuid(),
    lease = new Lease();
  let ready = false;
  const heartbeat = async () => {
    const sent = performance.now();
    const grant = await rpc("heartbeat", { id, epoch, session, ready });
    if (!Number.isSafeInteger(grant.version) || grant.epoch !== epoch)
      throw Error("bad grant");
    lease.renew(sent);
    const cell = cells.get(id);
    if (cell?.lease === lease)
      cell.version = Math.max(cell.version, grant.version);
    return grant;
  };
  const grant = await heartbeat();
  acquired();
  const uid = 60000 + slot;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await Bun.file(file).exists())) {
    if (epoch !== 1) throw Error("restore required");
    await rpc("bootstrap", { id, session });
    const db = new Database(file, { create: true });
    db.run("create table cloud_identity(tenant text,lineage text)");
    db.run("insert into cloud_identity values(?,?)", [id, grant.lineage]);
    db.close();
  }
  inspect(file, id, grant.lineage);
  await chown(dir, uid, uid);
  await chown(file, uid, uid);
  const gateway = "http://10.77." + slot + ".1";
  const secrets = {
    VEIN_SIGNING_KEY: grant.signing,
    VEIN_EVENT_KEY: grant.event,
    VEIN_ADMIN_TOKEN: grant.admin,
    VEIN_DB: "/var/lib/vein-cloud/cell/vein.db",
    VEIN_CELL_EPOCH: String(epoch),
    VEIN_EXIT_ON_FENCE: "1",
    VEIN_LEASE_URL: gateway + ":9092/" + id,
    VEIN_LEASE_TTL_MS: "3000",
    VEIN_OUTBOUND_PROXY: gateway + ":9090",
  };
  const latest = await heartbeat();
  const replica = Bun.spawn(
    ["litestream", "replicate", "-config", import.meta.dir + "/litestream.yml"],
    {
      env: {
        PATH: process.env.PATH,
        AWS_ACCESS_KEY_ID: replicaEnv.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: replicaEnv.AWS_SECRET_ACCESS_KEY,
        AWS_SESSION_TOKEN: replicaEnv.AWS_SESSION_TOKEN,
        DB_PATH: file,
        EPOCH_PREFIX: path.slice(0, -1),
        R2_BUCKET: env("R2_BUCKET"),
        R2_ENDPOINT: env("R2_ENDPOINT"),
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  cells.set(id, {
    id,
    epoch,
    slot,
    lease,
    event: grant.event,
    admin: grant.admin,
    ingress: grant.ingress,
    version: latest.version,
    file,
  });
  const unit = "vein-cloud-" + id + "-" + epoch;
  try {
    const child = Bun.spawn(
      [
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
        "/bin/sh",
        "-ec",
        Object.keys(secrets)
          .map((k) => "IFS= read -r " + k + " && export " + k + " || exit 1")
          .join("\n") + "\nexec /usr/local/bin/vein --prod --litestream",
      ],
      {
        env: { PATH: process.env.PATH },
        stdin: Buffer.from(Object.values(secrets).join("\n") + "\n"),
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    while (
      lease.active() &&
      child.exitCode === null &&
      replica.exitCode === null
    ) {
      await Bun.sleep(2000);
      if (!lease.active()) break;
      try {
        if (!ready) {
          const health = await fetch(
            "http://10.77." + slot + ".2:8288/healthz",
            { signal: AbortSignal.timeout(1000), redirect: "error" },
          );
          ready = health.ok;
        }
        await heartbeat();
      } catch {
        /* Local lease expires independently. */
      }
    }
  } finally {
    cells.delete(id);
    replica.kill();
    await Bun.spawn(["systemctl", "stop", unit], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
    await replica.exited;
  }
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
  Bun.serve({
    port: 9092,
    hostname: "0.0.0.0",
    maxRequestBodySize: 131072,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
      const cell = cells.get(path.split("/").at(-1)!);
      if (!cell?.lease.active()) return new Response(null, { status: 503 });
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
      const data = await req.arrayBuffer();
      if (!leaseStillHeld(cell)) return new Response(null, { status: 503 });
      if (
        !sync &&
        req.headers.get("x-vein-credential-version") !== String(cell.version)
      )
        return new Response(null, { status: 412 });
      const seq = Number(req.headers.get("x-vein-journal-seq"));
      const raw = new TextDecoder().decode(data);
      const eventId = sync ? "" : JSON.parse(raw).id;
      const bodyHash = await digest(raw);
      if (!sync) {
        if (!eventId || typeof eventId !== "string")
          return new Response(null, { status: 400 });
        const seen = receipt(cell.file, eventId, bodyHash, seq);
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
        receipt(cell.file, eventId, bodyHash, seq, true);
      return new Response(null, { status: r.status });
    },
  });
  const used = new Set<number>(),
    started = new Set<string>();
  for (;;) {
    const assignments = await rpc("assignments", {}).catch(() => []);
    for (const { tenant, epoch, staged_digest } of assignments) {
      const key = prefix(tenant, epoch);
      if (
        started.has(key) ||
        cells.has(tenant) ||
        (!process.env.GRANT_URL && !JSON.parse(env("REPLICAS"))[key])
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
