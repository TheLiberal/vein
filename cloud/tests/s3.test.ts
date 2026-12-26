import { S3Client } from "@aws-sdk/client-s3";
import { vaultWriter } from "../host-agent/vault";
import { createHash } from "node:crypto";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { prefix, mirror, restore } from "../host-agent/backup";
test("Litestream S3 replica to vault and back", async () => {
  const root = await mkdtemp(tmpdir() + "/vein-s3-"),
    id = crypto.randomUUID(),
    lineage = crypto.randomUUID(),
    path = prefix(id, 1);
  const engine = process.env.VEIN_DR_ENGINE;
  let active = 1;
  const eventKey = crypto.randomUUID();
  const start = async (epoch: number, db: string) => {
    const proc = Bun.spawn(
      [engine!, "--prod", "--litestream", "--port", "18288"],
      {
        env: {
          PATH: process.env.PATH,
          VEIN_DB: db,
          VEIN_EVENT_KEY: eventKey,
          VEIN_SIGNING_KEY: crypto.randomUUID(),
          VEIN_ADMIN_TOKEN: crypto.randomUUID(),
          VEIN_EXIT_ON_FENCE: "1",
          VEIN_LEASE_TTL_MS: "1500",
          VEIN_CELL_EPOCH: String(epoch),
          VEIN_LEASE_URL: server.url.origin + "/lease",
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    for (let n = 0; n < 60; n++) {
      const health = await fetch("http://127.0.0.1:18288/healthz").catch(
        () => null,
      );
      if (health?.ok) return proc;
      await Bun.sleep(100);
    }
    proc.kill();
    throw Error("engine startup failed");
  };
  const objects = new Map<string, Uint8Array>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url),
        [bucket, ...parts] = url.pathname.slice(1).split("/"),
        name = parts.join("/");
      if (bucket === "lease")
        return new Response(null, {
          status:
            req.headers.get("x-vein-cell-epoch") === String(active) ? 200 : 503,
          headers: { "X-Vein-Cell-Epoch": String(active) },
        });
      const key = bucket + "/" + name;
      if (url.searchParams.has("list-type") || !name) {
        const pre = url.searchParams.get("prefix") ?? "";
        const list = Array.from(objects)
          .filter(([k]) => k.startsWith(bucket + "/" + pre))
          .map(
            ([k, b]) =>
              "<Contents><Key>" +
              k.slice(bucket.length + 1) +
              "</Key><Size>" +
              b.length +
              '</Size><ETag>"test"</ETag><LastModified>2026-01-01T00:00:00Z</LastModified></Contents>',
          )
          .join("");
        return new Response(
          '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>' +
            list +
            "</ListBucketResult>",
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (req.method === "PUT") {
        const data = new Uint8Array(await req.arrayBuffer());
        if (
          bucket === "vault" &&
          (req.headers.get("if-none-match") !== "*" ||
            req.headers.get("x-amz-checksum-sha256") !==
              createHash("sha256").update(data).digest("base64"))
        )
          return new Response(null, { status: 400 });
        objects.set(key, data);
        return new Response(null, { headers: { etag: '"test"' } });
      }
      const body = objects.get(key);
      return body
        ? new Response(Buffer.from(body), {
            headers: { "content-length": String(body.length) },
          })
        : new Response(null, { status: 404 });
    },
  });
  const endpoint = server.url.origin,
    accessKeyId = crypto.randomUUID(),
    secretAccessKey = crypto.randomUUID();
  const client = (bucket: string) =>
    new Bun.S3Client({
      endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      region: "auto",
    });
  const db = new Database(root + "/input.db", { create: true });
  db.run("create table cloud_identity(tenant text,lineage text)");
  db.run("insert into cloud_identity values(?,?)", [id, lineage]);
  const primary = engine ? await start(1, root + "/input.db") : null;
  const push = (epoch: number) =>
    fetch("http://127.0.0.1:18288/e/" + eventKey, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Vein-Cell-Epoch": String(epoch),
      },
      body: JSON.stringify({ name: "dr/test", id: "epoch-" + epoch }),
    });
  const checkpoint = new Database(":memory:");
  const config = (
    await Bun.file(import.meta.dir + "/../host-agent/litestream.yml").text()
  ).replace("10s", "1s");
  await Bun.write(root + "/config", config);
  const p = Bun.spawn(
    ["litestream", "replicate", "-config", root + "/config"],
    {
      stdout: "ignore",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH,
        DB_PATH: root + "/input.db",
        AWS_ACCESS_KEY_ID: accessKeyId,
        AWS_SECRET_ACCESS_KEY: secretAccessKey,
        R2_ENDPOINT: endpoint,
        R2_BUCKET: "replica",
        EPOCH_PREFIX: path.slice(0, -1),
      },
    },
  );
  try {
    for (let i = 0; i < 80 && objects.size === 0; i++) await Bun.sleep(125);
    expect(
      Array.from(objects.keys()).some(
        (k) => k.startsWith("replica/" + path + "000") && k.endsWith(".ltx"),
      ),
    ).toBeTrue();
    if (primary) {
      expect((await push(1)).ok).toBeTrue();
      for (
        let n = 0;
        n < 100 &&
        !Array.from(objects.keys()).some((k) => k.includes("/0000/"));
        n++
      )
        await Bun.sleep(100);
      active = 2;
      await Promise.race([primary.exited, Bun.sleep(5000)]);
      expect(primary.exitCode).not.toBeNull();
    }
    const writer = vaultWriter(
      "vault",
      new S3Client({
        endpoint,
        forcePathStyle: true,
        region: "us-east-2",
        credentials: { accessKeyId, secretAccessKey },
      }),
    );
    expect(
      await mirror(client("replica"), writer, path, checkpoint),
    ).toBeTrue();
    const restored = await restore(
      client("replica"),
      client("vault"),
      id,
      1,
      lineage,
      root + "/out.db",
    );
    expect(
      await restore(null, client("vault"), id, 1, lineage, root + "/vault.db"),
    ).toBe(restored);
    if (primary) {
      const out = new Database(root + "/vault.db", {
        readwrite: true,
        create: false,
      });
      expect(
        out.query("select id from events where id='epoch-1'").values(),
      ).toEqual([["epoch-1"]]);
      out.close();
      const replacement = await start(2, root + "/vault.db");
      try {
        expect((await push(1)).ok).toBeFalse();
        expect((await push(2)).ok).toBeTrue();
      } finally {
        replacement.kill();
        await replacement.exited;
      }
    }
  } finally {
    if (primary && primary.exitCode === null) primary.kill();
    p.kill();
    await p.exited;
    db.close();
    checkpoint.close();
    server.stop(true);
    await rm(root, { recursive: true });
  }
}, 60000);
