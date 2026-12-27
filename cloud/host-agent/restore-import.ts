import { Database } from "bun:sqlite";
import { copyFile, lchown, mkdtemp, rm, lstat } from "node:fs/promises";
import { installPauseRules } from "./console";
import type { Runtime } from "./upgrade";

const tables = [
  "apps",
  "functions",
  "events",
  "runs",
  "function_events",
  "event_waiters",
  "cron_state",
  "throttle_buckets",
  "realtime_messages",
  "grouped_event_keys",
  "event_runs",
  "event_counter",
];
const paused = ["cloud_paused", "cloud_due"];

function presentTargetPause(db: Database) {
  return db
    .query("select 1 from main.sqlite_schema where name='cloud_import_pause'")
    .get();
}

// Only data from ordinary tables crosses the boundary. Never install an
// uploaded schema, trigger, fence, worker claim or journal receipt.
export function transfer(file: string, source: string, mode: string) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; PRAGMA wal_autocheckpoint=0",
    );
    if (mode === "activate") {
      db.transaction(() => {
        db.run("drop table cloud_import_pause");
        db.run("drop trigger cloud_import_guard");
      })();
      return;
    }
    db.run("attach database ? as src", [source]);
    if (db.query("pragma src.integrity_check").values()[0]?.[0] !== "ok")
      throw Error("integrity");
    const present = (name: string) =>
      !!db
        .query(
          "select 1 from src.sqlite_schema where type='table' and name=? and upper(sql) not like 'CREATE VIRTUAL%'",
        )
        .get(name);
    if (
      mode !== "rollback" &&
      ["cloud_identity", "cloud_receipts", "cloud_replay"].some(present)
    )
      throw Error("private metadata");
    if (present(paused[0]) !== present(paused[1]))
      throw Error("incomplete pauses");
    const copy = [...tables, ...paused.filter(present)];
    for (const table of copy) {
      if (!present(table)) throw Error("missing " + table);
      const columns = (schema: string) =>
        db
          .query("pragma " + schema + ".table_xinfo(" + table + ")")
          .values()
          .map((row) => [row[1], row[2], row[6]])
          .sort();
      const expected =
        table === "cloud_paused"
          ? ["env", "fn_id"]
          : table === "cloud_due"
            ? ["due", "id"]
            : null;
      if (expected) {
        if (
          JSON.stringify(columns("src").map((c) => c[0])) !==
          JSON.stringify(expected)
        )
          throw Error("schema " + table);
      } else if (
        JSON.stringify(columns("main")) !== JSON.stringify(columns("src"))
      )
        throw Error("schema " + table);
    }
    if (mode === "validate") return;
    db.transaction(() => {
      if (
        mode === "clone" &&
        (presentTargetPause(db) ||
          tables
            .filter((t) => t !== "event_counter")
            .some((t) =>
              db.query("select 1 from main." + t + " limit 1").get(),
            ))
      )
        throw Error("nonempty");
      installPauseRules(db);
      db.exec(
        "drop trigger if exists main.cloud_import_guard; drop table if exists main.cloud_import_pause; delete from run_claims",
      );
      for (const table of [...paused, ...tables])
        db.run("delete from main." + table);
      for (const table of copy) {
        const cols = db
          .query("pragma main.table_info(" + table + ")")
          .values()
          .map((row) => '"' + row[1] + '"')
          .join(",");
        db.run(
          "insert into main." +
            table +
            " (" +
            cols +
            ") select " +
            cols +
            " from src." +
            table,
        );
      }
      db.run(
        "update runs set status='QUEUED',claimed_at_ms=0,claim_gen=claim_gen+1 where status='RUNNING'",
      );
      if (mode !== "rollback" || present("cloud_import_pause")) {
        db.exec(`create table cloud_import_pause(id integer);
          create trigger cloud_import_guard before update of status on runs when new.status='RUNNING'
          begin select raise(abort,'Import paused'); end;`);
      }
    }).immediate();
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [file, source, mode, raw] = process.argv.slice(2);
  const uid = Number(raw);
  if (process.getuid!() !== uid) {
    if (!Number.isInteger(uid) || uid < 60001 || uid > 60254) process.exit(1);
    process.setgroups!([]);
    process.setgid!(uid);
    process.setuid!(uid);
  }
  process.umask(0o077);
  transfer(file, source, mode);
}

export async function worker(
  file: string,
  source: string,
  mode: string,
  uid: number,
  active: () => boolean,
) {
  if (!active()) throw Error("fenced");
  const child = Bun.spawn(
    [process.execPath, import.meta.path, file, source, mode, String(uid)],
    {
      env: { PATH: process.env.PATH },
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3600000,
      killSignal: "SIGKILL",
    },
  );
  const timer = setInterval(() => {
    if (!active()) child.kill("SIGKILL");
  }, 250);
  try {
    if ((await child.exited) !== 0) throw Error("import " + mode);
  } finally {
    clearInterval(timer);
  }
}

// Keep backup and upload outside the slot. Only the unprivileged worker
// receives a private copy, removed before releasing the slot.
export async function slotCopy(
  source: string,
  uid: number,
  run: (copy: string) => Promise<void>,
) {
  const dir = await mkdtemp(source + ".work-");
  try {
    const path = dir + "/input.db";
    const stat = await lstat(source);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("unsafe snapshot");
    await copyFile(source, path);
    if (uid !== process.getuid!()) {
      await lchown(path, uid, uid);
      await lchown(dir, uid, uid);
    }
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function promote(
  runtime: Runtime,
  engine: string,
  replace: boolean,
  apply: (mode: string) => Promise<void>,
) {
  const check = () => {
    if (!runtime.active()) throw Error("fenced");
  };
  async function boot() {
    check();
    await runtime.start(engine);
    if (!(await runtime.healthy())) throw Error("unhealthy");
    check();
  }
  check();
  await runtime.stop();
  let changed = false;
  try {
    await runtime.snapshot();
    check();
    await apply(replace ? "replace" : "clone");
    changed = true;
    await boot();
    if (replace) await apply("activate");
    return true;
  } catch {
    check();
    await runtime.stop();
    if (changed) await apply("rollback");
    await boot();
    return false;
  }
}
