// Regression tests for deploy/entrypoint.sh Litestream restore, epoch-scoped prefixes,
// fail-closed VEIN_EXPECT_EXISTING_DB, PUT-cost-safe defaults, and argument quoting.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRYPOINT = join(import.meta.dir, "../deploy/entrypoint.sh");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findLitestream(): string | null {
  if (process.env.LITESTREAM_BIN && existsSync(process.env.LITESTREAM_BIN)) {
    return process.env.LITESTREAM_BIN;
  }
  const which = Bun.spawnSync(["which", "litestream"]);
  if (which.exitCode === 0) {
    const p = new TextDecoder().decode(which.stdout).trim();
    if (p && existsSync(p)) return p;
  }
  return null;
}

function writeStubVein(dir: string): string {
  const stub = join(dir, "stub-vein.sh");
  writeFileSync(
    stub,
    `#!/usr/bin/env sh
set -eu
printf 'STUB_VEIN_STARTED argc=%s' "$#"
for a in "$@"; do
  printf ' [%s]' "$a"
done
printf '\\n'
exit 0
`
  );
  chmodSync(stub, 0o755);
  return stub;
}

afterAll(() => {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("deploy/entrypoint.sh validation, config generation, and fail-closed checks", () => {
  test("fails fast on invalid/empty/leading-zero/overflow VEIN_CELL_EPOCH and invalid boolean flags", () => {
    const dir = makeTempDir("vein-ep-bad-");
    const stub = writeStubVein(dir);
    for (const bad of ["", "not-a-number", "-1", "08", "9223372036854775808"]) {
      const res = Bun.spawnSync(["sh", ENTRYPOINT], {
        env: {
          ...process.env,
          VEIN_BIN: stub,
          VEIN_DB: join(dir, "v.db"),
          VEIN_CELL_EPOCH: bad,
        },
      });
      expect(res.exitCode).toBe(2);
    }

    const badBool = Bun.spawnSync(["sh", ENTRYPOINT], {
      env: {
        ...process.env,
        VEIN_BIN: stub,
        VEIN_DB: join(dir, "v.db"),
        VEIN_EXPECT_EXISTING_DB: "maybe",
      },
    });
    expect(badBool.exitCode).toBe(2);
  });

  test("generates sane sync-interval default (10s), retention: 0s for none, and honors --cell-epoch CLI override", () => {
    const dir = makeTempDir("vein-ep-cfg-");
    const stubVein = writeStubVein(dir);
    const cfgPath = join(dir, "ls.yml");
    const mockLs = join(dir, "mock-litestream.sh");
    writeFileSync(mockLs, "#!/usr/bin/env sh\nexit 0\n");
    chmodSync(mockLs, 0o755);

    const res = Bun.spawnSync(["sh", ENTRYPOINT, "--cell-epoch", "9"], {
      env: {
        ...process.env,
        VEIN_BIN: stubVein,
        LITESTREAM_BIN: mockLs,
        VEIN_LITESTREAM_CFG: cfgPath,
        VEIN_DB: join(dir, "v.db"),
        VEIN_BACKUP_S3_URL: "s3://bucket-a/vein.db?endpoint=https://r2.example.com",
        VEIN_BACKUP_S3_URL_2: "s3://bucket-b/vein.db",
        VEIN_BACKUP_RETENTION: "none",
        VEIN_CELL_EPOCH: "7",
      },
    });
    expect(res.exitCode).toBe(0);
    const cfg = readFileSync(cfgPath, "utf8");
    expect(cfg).not.toContain("endpoint:");
    expect(cfg).toContain("sync-interval: 10s");
    expect(cfg).toContain("retention: 0s");
    expect(cfg).toContain("snapshot-interval: 6h");
    expect(cfg).toContain("url: s3://bucket-a/vein.db/epoch-9?endpoint=https://r2.example.com");
    expect(cfg).toContain("url: s3://bucket-b/vein.db/epoch-9");
  });

  test("scopes R2 and secondary endpoints independently and rejects YAML injection", () => {
    const dir = makeTempDir("vein-ep-s3-");
    const cfg = join(dir, "ls.yml");
    const env = {
      ...process.env,
      VEIN_DB: join(dir, "v.db"),
      VEIN_LITESTREAM_CFG: cfg,
      LITESTREAM_BIN: "/usr/bin/true",
      VEIN_BACKUP_S3_URL: "s3://first/db",
      VEIN_BACKUP_S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
      VEIN_BACKUP_S3_URL_2: "s3://second/db",
      VEIN_BACKUP_S3_SECONDARY_ENDPOINT: "http://localhost:9000",
      VEIN_BACKUP_S3_2_REGION: "us-east-1",
    };
    expect(Bun.spawnSync(["sh", ENTRYPOINT], { env }).exitCode).toBe(0);
    const config = Bun.YAML.parse(readFileSync(cfg, "utf8")) as any;
    expect(config.dbs[0].replicas.map(({ endpoint, region }: any) => [endpoint, region])).toEqual([
      [env.VEIN_BACKUP_S3_ENDPOINT, "auto"],
      [env.VEIN_BACKUP_S3_SECONDARY_ENDPOINT, "us-east-1"],
    ]);
    env.VEIN_BACKUP_S3_ENDPOINT = "https://bad\n        skip-verify: true";
    expect(Bun.spawnSync(["sh", ENTRYPOINT], { env }).exitCode).toBe(2);
  });

  test("fails closed when VEIN_EXPECT_EXISTING_DB=1 with unset backup URL or 0-byte DB", () => {
    const dir = makeTempDir("vein-ep-failclosed-");
    const stubVein = writeStubVein(dir);

    // Unset VEIN_BACKUP_S3_URL + missing DB
    const res1 = Bun.spawnSync(["sh", ENTRYPOINT], {
      env: {
        ...process.env,
        VEIN_BIN: stubVein,
        VEIN_DB: join(dir, "missing.db"),
        VEIN_EXPECT_EXISTING_DB: "1",
      },
    });
    expect(res1.exitCode).toBe(1);

    // 0-byte empty local DB file must NOT bypass VEIN_EXPECT_EXISTING_DB=1
    const zeroDb = join(dir, "zero.db");
    writeFileSync(zeroDb, "");
    const res2 = Bun.spawnSync(["sh", ENTRYPOINT], {
      env: {
        ...process.env,
        VEIN_BIN: stubVein,
        VEIN_DB: zeroDb,
        VEIN_EXPECT_EXISTING_DB: "1",
      },
    });
    expect(res2.exitCode).toBe(1);

    // VEIN_LEASE_URL + VEIN_BACKUP_S3_URL without VEIN_CELL_EPOCH fails fast (exit 2)
    const res3 = Bun.spawnSync(["sh", ENTRYPOINT], {
      env: {
        ...process.env,
        VEIN_BIN: stubVein,
        VEIN_DB: join(dir, "lease.db"),
        VEIN_LEASE_URL: "http://127.0.0.1:9/lease",
        VEIN_BACKUP_S3_URL: `file://${join(dir, "bk")}`,
      },
    });
    expect(res3.exitCode).toBe(2);

    // Local DB at higher epoch (.epoch=5) must refuse downgrade to VEIN_CELL_EPOCH=3 and preserve local DB
    const downDb = join(dir, "down.db");
    writeFileSync(downDb, "nonempty-db-bytes");
    writeFileSync(`${downDb}.epoch`, "5\n");
    const mockLs = join(dir, "mock-ls-down.sh");
    writeFileSync(mockLs, "#!/usr/bin/env sh\nexit 0\n");
    chmodSync(mockLs, 0o755);
    const res4 = Bun.spawnSync(["sh", ENTRYPOINT], {
      env: {
        ...process.env,
        VEIN_BIN: stubVein,
        LITESTREAM_BIN: mockLs,
        VEIN_LITESTREAM_CFG: join(dir, "down.yml"),
        VEIN_DB: downDb,
        VEIN_BACKUP_S3_URL: `file://${join(dir, "bk")}`,
        VEIN_CELL_EPOCH: "3",
      },
    });
    expect(res4.exitCode).toBe(1);
    expect(readFileSync(downDb, "utf8")).toBe("nonempty-db-bytes");
  });
});

const REAL_LITESTREAM = findLitestream();

describe("deploy/entrypoint.sh real Litestream v0.3.13 restore regressions", () => {
  if (!REAL_LITESTREAM && process.env.CI) {
    test("litestream must be installed in CI", () => {
      throw new Error("litestream binary not found in CI environment");
    });
    return;
  }
  const itOrSkip = REAL_LITESTREAM ? test : test.skip;

  itOrSkip("queries the configured S3 endpoint during cold restore", async () => {
    const dir = makeTempDir("vein-s3-restore-");
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        paths.push(new URL(req.url).pathname);
        return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", {
          headers: { "Content-Type": "application/xml" },
        });
      },
    });
    try {
      const proc = Bun.spawn(["sh", ENTRYPOINT], {
        env: {
          ...process.env,
          VEIN_BIN: writeStubVein(dir),
          VEIN_DB: join(dir, "v.db"),
          VEIN_LITESTREAM_CFG: join(dir, "ls.yml"),
          LITESTREAM_BIN: REAL_LITESTREAM!,
          VEIN_START_FENCED: "1",
          VEIN_BACKUP_S3_URL: "s3://test-bucket/db",
          VEIN_BACKUP_S3_ENDPOINT: server.url.origin,
          VEIN_BACKUP_S3_REGION: "us-east-1",
          AWS_ACCESS_KEY_ID: "test",
          AWS_SECRET_ACCESS_KEY: "test",
        },
      });
      expect(await proc.exited).toBe(0);
      expect(paths.some(path => path.startsWith("/test-bucket"))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  itOrSkip(
    "picks highest WAL position even if stale primary has newer mtime, falls back when primary is unreadable, preserves arg spaces, and fails closed when empty",
    async () => {
      const L = REAL_LITESTREAM!;
      const dir = makeTempDir("vein-ls-real-");
      const r1 = join(dir, "r1");
      const r2 = join(dir, "r2");
      mkdirSync(r1);
      mkdirSync(r2);
      const dbPath = join(dir, "v.db");
      const cfgPath = join(dir, "c.yml");

      writeFileSync(
        cfgPath,
        `dbs:
  - path: ${dbPath}
    replicas:
      - name: primary
        url: file://${r1}
        sync-interval: 1s
      - name: secondary
        url: file://${r2}
        sync-interval: 1s
`
      );

      // 1. Replicate row 1 to both replicas, then simulate primary outage while rows 2 and 3 replicate to secondary
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "PRAGMA journal_mode=WAL; create table t(i integer);"]);
      const repl = Bun.spawn([L, "replicate", "-config", cfgPath], { stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(1500);
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "insert into t values(1);"]);
      await Bun.sleep(2000);

      Bun.spawnSync(["chmod", "-R", "a-w", r1]);
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "insert into t values(2);"]);
      await Bun.sleep(1500);
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "insert into t values(3);"]);
      await Bun.sleep(2000);

      repl.kill("SIGKILL");
      await repl.exited;
      Bun.spawnSync(["chmod", "-R", "u+w", r1]);

      // Touch stale primary files into the future so mtime heuristic would wrongly pick primary!
      const future = new Date(Date.now() + 60_000);
      const findRes = Bun.spawnSync(["find", r1, "-type", "f"]);
      for (const f of new TextDecoder().decode(findRes.stdout).trim().split("\n").filter(Boolean)) {
        utimesSync(f, future, future);
      }

      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      rmSync(join(dir, ".v.db-litestream"), { recursive: true, force: true });

      const stubVein = writeStubVein(dir);
      const epCfg = join(dir, "ep.yml");

      // 2. entrypoint.sh must pick secondary (higher WAL offset) with rows 1,2,3 AND preserve spaced args!
      const run1 = Bun.spawnSync(["sh", ENTRYPOINT, "--db", dbPath, "--signing-key", "hello world key"], {
        env: {
          ...process.env,
          VEIN_BIN: stubVein,
          LITESTREAM_BIN: L,
          VEIN_LITESTREAM_CFG: epCfg,
          VEIN_DB: dbPath,
          VEIN_BACKUP_S3_URL: `file://${r1}`,
          VEIN_BACKUP_S3_URL_2: `file://${r2}`,
          VEIN_BACKUP_SYNC_INTERVAL: "5s",
          VEIN_EXPECT_EXISTING_DB: "1",
        },
      });
      expect(run1.exitCode).toBe(0);
      expect(new TextDecoder().decode(run1.stdout)).toContain("[hello world key]");
      const rows1 = new TextDecoder()
        .decode(Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "select group_concat(i) from t;"]).stdout)
        .trim();
      expect(rows1).toBe("1,2,3");

      // 3. Primary completely unreadable (chmod 000): entrypoint.sh must fall back to secondary and restore 1,2,3!
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      chmodSync(r1, 0o000);
      try {
        const run2 = Bun.spawnSync(["sh", ENTRYPOINT], {
          env: {
            ...process.env,
            VEIN_BIN: stubVein,
            LITESTREAM_BIN: L,
            VEIN_LITESTREAM_CFG: epCfg,
            VEIN_DB: dbPath,
            VEIN_BACKUP_S3_URL: `file://${r1}`,
            VEIN_BACKUP_S3_URL_2: `file://${r2}`,
            VEIN_EXPECT_EXISTING_DB: "1",
          },
        });
        expect(run2.exitCode).toBe(0);
        const rows2 = new TextDecoder()
          .decode(Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "select group_concat(i) from t;"]).stdout)
          .trim();
        expect(rows2).toBe("1,2,3");
      } finally {
        chmodSync(r1, 0o755);
      }

      // 4. Both replicas empty + VEIN_EXPECT_EXISTING_DB=1: MUST fail closed (exit 1, no DB created)!
      const empty1 = join(dir, "empty1");
      const empty2 = join(dir, "empty2");
      mkdirSync(empty1);
      mkdirSync(empty2);
      const missingDb = join(dir, "should-not-exist.db");
      const run3 = Bun.spawnSync(["sh", ENTRYPOINT], {
        env: {
          ...process.env,
          VEIN_BIN: stubVein,
          LITESTREAM_BIN: L,
          VEIN_LITESTREAM_CFG: epCfg,
          VEIN_DB: missingDb,
          VEIN_BACKUP_S3_URL: `file://${empty1}`,
          VEIN_BACKUP_S3_URL_2: `file://${empty2}`,
          VEIN_EXPECT_EXISTING_DB: "1",
        },
      });
      expect(run3.exitCode).toBe(1);
      expect(existsSync(missingDb)).toBe(false);
    },
    25_000
  );

  itOrSkip(
    "scopes backups by VEIN_CELL_EPOCH, handles skipped epochs without rolling back to base, and aborts on partial outage instead of rolling back",
    async () => {
      const L = REAL_LITESTREAM!;
      const dir = makeTempDir("vein-ls-epoch-");
      const base1 = join(dir, "b1");
      const base2 = join(dir, "b2");
      mkdirSync(base1);
      mkdirSync(base2);
      const dbPath = join(dir, "v.db");
      const stubVein = writeStubVein(dir);
      const epCfg = join(dir, "ep.yml");

      // Helper to replicate a DB to a specific URL once
      const replicateOnce = async (srcDb: string, dstDir: string) => {
        mkdirSync(dstDir, { recursive: true });
        const c = join(dir, `c-${Math.random().toString(36).slice(2)}.yml`);
        writeFileSync(
          c,
          `dbs:\n  - path: ${srcDb}\n    replicas:\n      - name: primary\n        url: file://${dstDir}\n        sync-interval: 1s\n`
        );
        const p = Bun.spawn([L, "replicate", "-config", c], { stdout: "ignore", stderr: "ignore" });
        await Bun.sleep(1800);
        p.kill("SIGKILL");
        await p.exited;
      };

      // Seed root (pre-epoch) with row 0, epoch-1 with rows 0,100
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "PRAGMA journal_mode=WAL; create table t(i integer); insert into t values(0);"]);
      await replicateOnce(dbPath, base1);
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "insert into t values(100);"]);
      await replicateOnce(dbPath, join(base1, "epoch-1"));

      // Epoch skip: epoch-2 is empty, boot epoch-3 -> MUST find epoch-1 (rows 0,100), NOT ancient base (row 0)!
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      const skipRun = Bun.spawnSync(["sh", ENTRYPOINT], {
        env: {
          ...process.env,
          VEIN_BIN: stubVein,
          LITESTREAM_BIN: L,
          VEIN_LITESTREAM_CFG: epCfg,
          VEIN_DB: dbPath,
          VEIN_BACKUP_S3_URL: `file://${base1}`,
          VEIN_BACKUP_S3_URL_2: `file://${base2}`,
          VEIN_CELL_EPOCH: "3",
          VEIN_EXPECT_EXISTING_DB: "1",
        },
      });
      expect(skipRun.exitCode).toBe(0);
      const skipRows = new TextDecoder()
        .decode(Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "select group_concat(i) from t;"]).stdout)
        .trim();
      expect(skipRows).toBe("0,100");

      // Partial outage on epoch-3: replicate 0,100,300 to base1/epoch-3 only, then chmod 000 base1/epoch-3.
      // Booting epoch-3 MUST ABORT (exit 1) rather than silently rolling back to epoch-1!
      Bun.spawnSync(["/usr/bin/sqlite3", dbPath, "insert into t values(300);"]);
      await replicateOnce(dbPath, join(base1, "epoch-3"));
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      chmodSync(join(base1, "epoch-3"), 0o000);
      try {
        const outageRun = Bun.spawnSync(["sh", ENTRYPOINT], {
          env: {
            ...process.env,
            VEIN_BIN: stubVein,
            LITESTREAM_BIN: L,
            VEIN_LITESTREAM_CFG: epCfg,
            VEIN_DB: dbPath,
            VEIN_BACKUP_S3_URL: `file://${base1}`,
            VEIN_BACKUP_S3_URL_2: `file://${base2}`,
            VEIN_CELL_EPOCH: "3",
            VEIN_EXPECT_EXISTING_DB: "1",
          },
        });
        expect(outageRun.exitCode).toBe(1);
        expect(existsSync(dbPath)).toBe(false);
      } finally {
        chmodSync(join(base1, "epoch-3"), 0o755);
      }
      // Local DB from epoch-1 bumped to epoch-2 when backup is empty MUST preserve local DB (not delete it!)
      const localDir = makeTempDir("vein-ls-bump-");
      const localDb = join(localDir, "local.db");
      const emptyBackup = join(localDir, "empty-bk");
      mkdirSync(emptyBackup);
      Bun.spawnSync(["/usr/bin/sqlite3", localDb, "PRAGMA journal_mode=WAL; create table t(i integer); insert into t values(42);"]);
      writeFileSync(`${localDb}.epoch`, "1\n");
      const bumpRun = Bun.spawnSync(["sh", ENTRYPOINT], {
        env: {
          ...process.env,
          VEIN_BIN: stubVein,
          LITESTREAM_BIN: L,
          VEIN_LITESTREAM_CFG: join(localDir, "ep.yml"),
          VEIN_DB: localDb,
          VEIN_BACKUP_S3_URL: `file://${emptyBackup}`,
          VEIN_CELL_EPOCH: "2",
          VEIN_EXPECT_EXISTING_DB: "1",
        },
      });
      expect(bumpRun.exitCode).toBe(0);
      expect(existsSync(localDb)).toBe(true);
      const localRows = new TextDecoder()
        .decode(Bun.spawnSync(["/usr/bin/sqlite3", localDb, "select group_concat(i) from t;"]).stdout)
        .trim();
      expect(localRows).toBe("42");
    },
    25_000
  );
});
