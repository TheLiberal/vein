import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, cp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { choose } from "../host-agent/backup";
test("Litestream restores the highest common-lineage txid and rejects foreign databases", async () => {
  const root = await mkdtemp(tmpdir() + "/vein-dr-");
  const id = crypto.randomUUID(),
    lineage = crypto.randomUUID();
  const db = new Database(root + "/input.db", { create: true });
  db.run("create table cloud_identity(tenant text,lineage text)");
  db.run("insert into cloud_identity values(?,?)", [id, lineage]);
  db.run("create table changes(n integer)");
  await Bun.write(
    root + "/config",
    "dbs:\n  - path: " +
      root +
      "/input.db\n    replica:\n      type: file\n      path: " +
      root +
      "/r2\n      sync-interval: 1s\n",
  );
  const p = Bun.spawn(
    ["litestream", "replicate", "-config", root + "/config"],
    { stdout: "ignore", stderr: "ignore" },
  );
  async function waitForSegment(level: number) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const names = await readdir(root + "/r2/ltx/" + level).catch(() => []);
      if (names.some((n) => n.endsWith(".ltx"))) return;
      await Bun.sleep(125);
    }
    throw Error("segment missing");
  }
  try {
    await waitForSegment(9);
    await cp(root + "/r2", root + "/vault", { recursive: true });
    db.run("insert into changes values(42)");
    await waitForSegment(0);
    const best = await choose(root, id, lineage);
    expect(best.dir).toBe(root + "/r2");
    const out = new Database(best.file, { readwrite: true, create: false });
    expect(out.query("select * from changes").values()).toEqual([[42]]);
    out.close();
    await expect(choose(root, crypto.randomUUID(), lineage)).rejects.toThrow();
  } finally {
    p.kill();
    await p.exited;
    db.close();
    await rm(root, { recursive: true });
  }
}, 30000);

import { mirror, prefix } from "../host-agent/backup";
test("two LTX segments make one append and failure never advances the checkpoint", async () => {
  const path = prefix(crypto.randomUUID(), 1);
  const files = [1, 2].map((n) => ({
    key:
      path +
      "ltx/0/" +
      String(n).padStart(16, "0") +
      "-" +
      String(n).padStart(16, "0") +
      ".ltx",
    eTag: String(n),
    size: 1,
  }));
  const source = {
    list: async () => ({ contents: files }),
    file: () => new Blob(["x"]),
  } as unknown as Bun.S3Client;
  let writes = 0;
  const vault = {
    write: async (key: string, data: string) => {
      expect(key.startsWith(path)).toBeTrue();
      expect(Object.keys(JSON.parse(data).files)).toHaveLength(2);
      if (!writes++) throw Error("offline");
    },
  } as unknown as Bun.S3Client;
  const db = new Database(":memory:");
  await expect(mirror(source, vault, path, db)).rejects.toThrow("offline");
  expect(await mirror(source, vault, path, db)).toBeTrue();
  expect(await mirror(source, vault, path, db)).toBeFalse();
  expect(writes).toBe(2);
  db.close();
});
