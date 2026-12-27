import { Database } from "bun:sqlite";
import {
  mkdtemp,
  lchown,
  statfs,
  chmod,
  lstat,
  rm,
  rename,
  readFile,
} from "node:fs/promises";
import { isId, uuid } from "../control-plane/service";
import { localSegment, prefix } from "./backup";
import { replica } from "../control-plane/plans";

export interface Runtime {
  active(): boolean;
  stop(): Promise<void>;
  snapshot(): Promise<void>;
  start(binary: string): Promise<void>;
  healthy(): Promise<boolean>;
}
export async function rolling(
  runtime: Runtime,
  current: string,
  target: string,
) {
  const boot = async (binary: string) => {
    if (!runtime.active()) throw Error("fenced");
    await runtime.start(binary);
    if (!(await runtime.healthy()) || !runtime.active())
      throw Error("unhealthy");
  };
  if (!runtime.active()) throw Error("fenced");
  await runtime.stop();
  try {
    await runtime.snapshot();
    await boot(target);
    return target;
  } catch {
    // Never rewind a live database. Only roll out backward-compatible migrations.
    await runtime.stop();
    await boot(current);
    return current;
  }
}
export async function binary(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("invalid release");
  const path = "/usr/local/lib/vein/" + version + "/vein";
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022 || !(stat.mode & 1))
    throw Error("untrusted release");
  return path;
}
// A stopped cell must leave a regular database and regular SQLite sidecars.
async function regular(file: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const st = await lstat(file + suffix);
      if (!st.isFile() || st.nlink !== 1) throw Error("unsafe SQLite path");
    } catch (error: any) {
      if (!suffix || error.code !== "ENOENT") throw error;
    }
  }
}
export async function snapshot(
  file: string,
  destination: string,
  uid = process.getuid!(),
  timeout = 120000,
) {
  // The supervisor owns the parent of this temporary directory. Only the
  // slot process opens SQLite or creates WAL sidecars in the cell directory.
  const dir = await mkdtemp(destination + ".");
  const temp = dir + "/snapshot";
  const owner = process.getuid!(),
    group = process.getgid!();
  try {
    if (uid !== owner) await lchown(dir, uid, uid);
    const worker = Bun.spawn(
      [process.execPath, import.meta.path, "snapshot", file, String(uid), temp],
      {
        env: { PATH: process.env.PATH },
        stdout: "ignore",
        stderr: "ignore",
        timeout,
        killSignal: "SIGKILL",
      },
    );
    const status = await worker.exited;
    if (status === 3) throw Error("unsafe SQLite path");
    if (status !== 0) throw Error("snapshot failed");
    // Revoke directory access before checking or publishing the output.
    if (uid !== owner) await lchown(dir, owner, group);
    await chmod(dir, 0o700);
    await regular(temp);
    if (uid !== owner) await lchown(temp, owner, group);
    await chmod(temp, 0o600);
    await rename(temp, destination);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function drained(
  file: string,
  uid: number,
  parked: ReadonlySet<string>,
) {
  const child = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      "drained",
      file,
      String(uid),
      JSON.stringify([...parked]),
    ],
    {
      env: { PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
    },
  );
  return (await child.exited) === 0;
}
export async function idle(file: string, uid = process.getuid!()) {
  const child = Bun.spawn(
    [process.execPath, import.meta.path, "idle", file, String(uid)],
    {
      env: { PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
    },
  );
  const status = await child.exited;
  if (status !== 0 && status !== 2) throw Error("idle check failed");
  return status === 0;
}
function isIdle(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return (
      !db
        .query(
          "select 1 from runs where status not in ('FAILED','COMPLETED','CANCELLED') limit 1",
        )
        .get() && !db.query("select 1 from cron_state limit 1").get()
    );
  } finally {
    db.close();
  }
}
export class Slots {
  private used = new Map<number, string>();
  constructor(readonly limit: number) {}
  take(owner: string) {
    for (let i = 1; i <= this.limit; i++)
      if (!this.used.has(i)) {
        this.used.set(i, owner);
        return i;
      }
    return 0;
  }
  release(slot: number, owner: string) {
    if (this.used.get(slot) === owner) this.used.delete(slot);
  }
}
export async function networkBytes(slot: number) {
  return Number(
    await readFile("/sys/class/net/vc" + slot + "/statistics/rx_bytes", "utf8"),
  );
}
// Keep accounting out of the engine schema. The Blood SQLite implementation
// cannot write a database containing native SQLite triggers. Scan in a child
// process so large histories never block the agent's lease loop.
function collect(
  file: string,
  checkpoint: string,
  bytes: number,
  epoch: number,
  uid: number,
) {
  // Only the trusted accounting worker sees the checkpoint. Bound the reader's
  // lifetime and output before accepting its rows as data.
  const reader = Bun.spawnSync(
    [process.execPath, import.meta.path, "scan", file, String(uid)],
    {
      env: { PATH: process.env.PATH },
      stdout: "pipe",
      stderr: "ignore",
      timeout: 45000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (reader.exitCode !== 0) throw Error("scan failed");
  const { rows, size } = JSON.parse(reader.stdout.toString());
  if (!Number.isSafeInteger(size) || size < 0 || !Array.isArray(rows))
    throw Error("invalid scan");

  const db = new Database(checkpoint, { create: true });
  try {
    db.exec(`create table if not exists cloud_usage(env text primary key,runs integer default 0,steps integer default 0,egress integer default 0,dlq integer default 0,pending text);
 create table if not exists cloud_failures(run text primary key,env text);
 create table if not exists seen(run text primary key,steps integer,failed integer);
 create temp table current_runs(run text primary key,env text,steps integer,failed integer);`);
    const add = db.prepare("insert into current_runs values(?,?,?,?)");
    db.transaction(() => {
      const baseline =
        epoch > 1 && !db.query("select 1 from cloud_usage limit 1").get();
      for (const row of rows) {
        if (
          typeof row.id !== "string" ||
          typeof row.env !== "string" ||
          !Number.isSafeInteger(row.steps) ||
          row.steps < 0
        )
          throw Error("invalid run");
        add.run(row.id, row.env, row.steps, Number(row.status === "FAILED"));
      }
      db.run(
        "insert into cloud_usage(env,egress) values('prod',?) on conflict(env) do update set egress=egress+excluded.egress",
        [bytes],
      );
      db.run("update cloud_usage set dlq=0");
      if (baseline)
        db.run("insert into seen select run,steps,failed from current_runs");
      db.exec(`insert into cloud_usage(env,runs,steps,dlq)
 select env,sum(s.run is null),sum(max(0,c.steps-coalesce(s.steps,0))),sum(c.failed)
 from current_runs c left join seen s using(run) group by env
 on conflict(env) do update set runs=runs+excluded.runs,steps=steps+excluded.steps,dlq=excluded.dlq;
 insert or ignore into cloud_failures select run,env from current_runs c left join seen s using(run) where c.failed and not coalesce(s.failed,0);
 delete from seen where run not in (select run from current_runs);
 insert or replace into seen select run,steps,failed from current_runs;`);
    })();
    return size;
  } finally {
    db.close();
  }
}
export async function sample(
  file: string,
  id: string,
  epoch: number,
  bytes: number,
  report: (b: object) => Promise<unknown>,
  checkpoint = file + ".usage",
  uid = process.getuid!(),
) {
  const worker = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      "sample",
      file,
      checkpoint,
      String(bytes),
      String(epoch),
      String(uid),
    ],
    {
      env: { PATH: process.env.PATH },
      stdout: "pipe",
      stderr: "ignore",
      timeout: 60000,
    },
  );
  if ((await worker.exited) !== 0) throw Error("usage collection failed");
  const size = Number(await new Response(worker.stdout).text());
  const db = new Database(checkpoint, { readwrite: true, create: false });
  try {
    for (const { env } of db.query("select env from cloud_usage").all() as {
      env: string;
    }[]) {
      if (!/^[\w-]{1,64}$/.test(env)) continue;
      const payload = db
        .transaction(() => {
          const r = db
            .query("select * from cloud_usage where env=?")
            .get(env) as any;
          if (r.pending) return JSON.parse(r.pending);
          const failed = db
            .query("select run from cloud_failures where env=? limit 100")
            .all(env)
            .map((r: any) => r.run);
          const dlq = r.dlq;
          const data = {
            id,
            env,
            operation: uuid(),
            runs: r.runs,
            steps: r.steps,
            failed,
            dlq,
            storageBytes: env === "prod" ? size : 0,
            egressBytes: r.egress,
          };
          db.run(
            "update cloud_usage set pending=?,runs=0,steps=0,egress=0 where env=?",
            [JSON.stringify(data), env],
          );
          return data;
        })
        .immediate();
      await report({ ...payload, epoch });
      db.transaction(() => {
        for (const run of payload.failed)
          db.run("delete from cloud_failures where run=?", [run]);
        db.run("update cloud_usage set pending=null where env=?", [env]);
      })();
    }
  } finally {
    db.close();
  }
}
// Run separately from the vault mirror, with read-only primary credentials.
// A customer outage must never delay the managed backup.
export async function copyReplica(
  source: Bun.S3Client,
  target: Bun.S3Client,
  path: string,
  checkpoint: Database,
  generation: string,
) {
  checkpoint.run(
    "create table if not exists exported(generation text,name text,primary key(generation,name))",
  );
  let continuationToken: string | undefined;
  do {
    const page = await source.list({ prefix: path, continuationToken });
    for (const obj of page.contents ?? []) {
      if (
        !obj.key.startsWith(path) ||
        !localSegment(obj.key.slice(path.length)) ||
        checkpoint
          .query("select 1 from exported where generation=? and name=?")
          .get(generation, obj.key)
      )
        continue;
      const written = await target.write(
        obj.key,
        new Response(source.file(obj.key).stream()),
      );
      if (written !== obj.size) throw Error("incomplete export");
      checkpoint.run("insert into exported values(?,?)", [generation, obj.key]);
    }
    continuationToken = page.nextContinuationToken;
  } while (continuationToken);
}
if (
  import.meta.main &&
  ["scan", "idle", "snapshot", "drained"].includes(process.argv[2])
) {
  const uid = Number(process.argv[4]),
    file = process.argv[3];
  if (process.getuid!() !== uid) {
    if (!Number.isInteger(uid) || uid < 60001 || uid > 60254)
      throw Error("bad slot");
    process.setgroups!([]);
    process.setgid!(uid);
    process.setuid!(uid);
    if (process.getuid!() !== uid || process.getgid!() !== uid)
      throw Error("privilege drop failed");
  }
  process.umask(0o077);
  try {
    await regular(file);
  } catch {
    process.exit(3);
  }
  if (process.argv[2] === "snapshot") {
    const temp = process.argv[5];
    const fs = await statfs(temp.slice(0, temp.lastIndexOf("/")));
    const needed =
      Bun.file(file).size +
      ((await Bun.file(file + "-wal").exists())
        ? Bun.file(file + "-wal").size
        : 0);
    if (fs.bavail * fs.bsize < needed * 2 + 1024 ** 3)
      throw Error("insufficient snapshot space");
    const db = new Database(file, { readonly: true });
    try {
      db.run("VACUUM INTO ?", [temp]);
    } finally {
      db.close();
    }
    process.exit(0);
  }
  if (process.argv[2] === "drained") {
    const { callbacksFinished } = await import("./agent");
    process.exit(
      callbacksFinished(file, new Set(JSON.parse(process.argv[5]))) ? 0 : 2,
    );
  }
  if (process.argv[2] === "idle") process.exit(isIdle(file) ? 0 : 2);
  const source = new Database(file, { readonly: true });
  try {
    const rows = source
      .query(
        "select id,env,status,(select count(*) from json_each(runs.steps_json)) steps from runs",
      )
      .iterate();
    let chunk = '{"size":' + Bun.file(file).size + ',"rows":[',
      first = true;
    for (const row of rows) {
      chunk += (first ? "" : ",") + JSON.stringify(row);
      first = false;
      if (chunk.length >= 65536) {
        await Bun.write(Bun.stdout, chunk);
        chunk = "";
      }
    }
    await Bun.write(Bun.stdout, chunk + "]}");
  } finally {
    source.close();
  }
} else if (import.meta.main && process.argv[2] === "sample") {
  process.umask(0o077);
  console.log(
    collect(
      process.argv[3],
      process.argv[4],
      Number(process.argv[5]),
      Number(process.argv[6]),
      Number(process.argv[7]),
    ),
  );
} else if (import.meta.main) {
  const env = (name: string) => {
    const v = process.env[name];
    if (!v) throw Error("missing " + name);
    return v;
  };
  const id = env("TENANT"),
    epoch = Number(env("EPOCH")),
    path = prefix(id, epoch);
  const url = new URL("/replica-target", env("DIRECTORY"));
  if (!isId(id) || url.protocol !== "https:") throw Error();
  const db = new Database(env("CHECKPOINT"), { create: true });
  const source = new Bun.S3Client({
    endpoint: env("R2_ENDPOINT"),
    bucket: env("R2_BUCKET"),
    region: process.env.REPLICA_REGION ?? "auto",
    accessKeyId: env("R2_ACCESS_KEY_ID"),
    secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
  });
  for (;;) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + env("EXPORT_TOKEN"),
          "content-type": "application/json",
        },
        body: JSON.stringify({ id, epoch }),
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw Error();
      const config = await res.json();
      if (config) {
        const target = replica(config);
        await copyReplica(
          source,
          new Bun.S3Client(target),
          path,
          db,
          new Bun.CryptoHasher("sha256")
            .update(JSON.stringify(target))
            .digest("hex"),
        );
      }
    } catch {
      console.error("Replica export failed", id, epoch);
    }
    await Bun.sleep(60000);
  }
}
