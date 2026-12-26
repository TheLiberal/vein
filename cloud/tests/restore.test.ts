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
    const [tail] = await readdir(root + "/r2/ltx/0");
    await Bun.write(root + "/r2/ltx/0/" + tail, "corrupt");
    await expect(choose(root, id, lineage)).rejects.toThrow();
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

import { stage } from "../host-agent/backup";
test("large snapshots survive bounded vault part uploads", async () => {
  const root = await mkdtemp(tmpdir() + "/vein-parts-");
  const path = prefix(crypto.randomUUID(), 1),
    name = "ltx/9/0000000000000001-0000000000000001.ltx";
  const payload = new Uint8Array(16 * 1024 * 1024 + 4).fill(17);
  const items = new Map<string, Blob>();
  const source = {
    list: async () => ({
      contents: [{ key: path + name, eTag: "first", size: payload.length }],
    }),
    file: () => new Blob([payload]),
  } as unknown as Bun.S3Client;
  const vault = {
    write: async (key: string, data: ArrayBuffer | string) => {
      items.set(key, new Blob([data]));
    },
    list: async () => ({
      contents: Array.from(items.keys(), (key) => ({ key })),
    }),
    file: (key: string) => items.get(key),
  } as unknown as Bun.S3Client;
  const db = new Database(":memory:");
  try {
    await mirror(source, vault, path, db);
    expect(items.size).toBe(3);
    await stage(source, vault, path, root);
    expect(
      Buffer.from(await Bun.file(root + "/vault/" + name).arrayBuffer()).equals(
        payload,
      ),
    ).toBeTrue();
  } finally {
    db.close();
    await rm(root, { recursive: true });
  }
});

import { receipt } from "../host-agent/receipts";
import { recoverLocal } from "../host-agent/recover";
test("local recovery includes WAL commits and refuses overwrite", async () => {
  const root = await mkdtemp(tmpdir() + "/vein-local-");
  const id = crypto.randomUUID(),
    lineage = crypto.randomUUID(),
    source = root + "/db",
    out = root + "/next";
  const db = new Database(source, { create: true });
  try {
    db.run("pragma journal_mode=WAL");
    db.run("create table cloud_identity(tenant text,lineage text)");
    db.run("insert into cloud_identity values(?,?)", [id, lineage]);
    db.run("create table cloud_replay(seq integer primary key)");
    db.run("insert into cloud_replay values(17)");
    expect(receipt(source, "order", "a", 18)).toBe("pending");
    expect(receipt(source, "order", "a", 18, true)).toBe("delivered");
    await recoverLocal(source, out, id, lineage);
    expect(receipt(out, "order", "a", 18)).toBe("delivered");
    expect(receipt(out, "order", "b", 18)).toBe("conflict");
    const restored = new Database(out, { readonly: true });
    expect(restored.query("select seq from cloud_replay").values()).toEqual([
      [18],
    ]);
    restored.close();
    await expect(recoverLocal(source, out, id, lineage)).rejects.toThrow(
      "unclean",
    );
  } finally {
    db.close();
    await rm(root, { recursive: true });
  }
});
