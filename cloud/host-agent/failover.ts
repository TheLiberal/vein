import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, link, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { maintain } from "../edge-gateway/direct";
import { env, post } from "../grant-broker/broker";
import { requireThat } from "../control-plane/service";
import { restore, hash, inspect, prefix } from "./backup";
type Target = {
  id: string;
  epoch: number;
  host: string;
  version: number;
  lineage: string;
};
type Call = (path: string, body: object) => Promise<any>;
function evidence(file: string) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    const has = (name: string) =>
      db
        .query("select 1 from sqlite_master where type='table' and name=?")
        .get(name);
    const after = has("cloud_replay")
      ? Number(
          db
            .query("select coalesce(max(seq),0) from cloud_replay")
            .values()[0][0],
        )
      : 0;
    requireThat(Number.isSafeInteger(after) && after >= 0);
    return {
      after,
      receipts: has("cloud_receipts")
        ? new Map(
            db.query("select id,digest from cloud_receipts").values() as [
              string,
              string,
            ][],
          )
        : new Map<string, string>(),
    };
  } finally {
    db.close();
  }
}
export async function failover(
  target: Target,
  file: string,
  apply: boolean,
  call: Call,
  recover: () => Promise<string>,
) {
  const { id, epoch, host, version, lineage } = target;
  prefix(id, epoch);
  const request = { id, epoch, host, version };
  const plan = await call("/plan", request);
  const replay = async (after: number) => {
    for (let i = 0; ; i++) {
      const next = await call("/plan", request);
      requireThat(next.epoch === epoch + 1 && next.host === host && i < 60);
      if (next.active && next.ready) break;
      await Bun.sleep(1000);
    }
    await call("/replay", { tenant: id, after });
    let cursor: string | undefined;
    do {
      const result = await call("/direct-replay", { tenant: id, cursor });
      requireThat(
        result.cursor === undefined ||
          (typeof result.cursor === "string" && result.cursor > (cursor ?? "")),
      );
      cursor = result.cursor;
    } while (cursor);
  };
  if (plan.epoch === epoch + 1) {
    requireThat(
      plan.host === host && plan.sha && Number.isSafeInteger(plan.after),
    );
    if (apply) await replay(plan.after);
    return {
      dryRun: !apply,
      epoch: plan.epoch,
      after: plan.after,
      txid: plan.txid,
      sha: plan.sha,
    };
  }
  requireThat(
    plan.epoch === epoch &&
      plan.version === version &&
      plan.host !== host &&
      !plan.active &&
      plan.reservation === "captured",
  );
  for (const suffix of ["-wal", "-shm", "-journal"])
    requireThat(!(await Bun.file(file + suffix).exists()));
  if (!apply) return { dryRun: true, ...request };
  const end = Date.now() + 1020000;
  for (;;) {
    const result = await call("/retire", request);
    if (result.retired === true) break;
    requireThat(
      result.retired === false &&
        Number.isSafeInteger(result.retryAt) &&
        result.retryAt <= end &&
        Date.now() < end,
    );
    await Bun.sleep(Math.max(1000, result.retryAt - Date.now()));
  }
  const txid = await recover();
  const scratch = await mkdtemp(file + ".verify-");
  let after: number, sha: string;
  try {
    const copy = scratch + "/db";
    await copyFile(file, copy);
    sha = await hash(copy);
    inspect(copy, id, lineage);
    after = evidence(copy).after;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  requireThat((await hash(file)) === sha);
  const status = await call("/status", { tenant: id });
  requireThat(
    Number.isSafeInteger(status.pruned) &&
      status.pruned <= after &&
      after <= status.high,
  );
  await call("/staged", { ...request, lineage, sha });
  await call("/attest", { ...request, sha, txid, after });
  requireThat((await hash(file)) === sha);
  const promoted = await call("/promote", { ...request, sha, txid });
  requireThat(promoted.epoch === epoch + 1);
  await replay(after);
  return { epoch: epoch + 1, txid, after, sha };
}
if (import.meta.main) {
  const id = env("TENANT"),
    epoch = Number(env("EPOCH")),
    lineage = env("LINEAGE");
  prefix(id, epoch);
  const vault = new Bun.S3Client({
    bucket: env("VAULT_BUCKET"),
    region: "us-east-2",
    accessKeyId: env("VAULT_ACCESS_KEY_ID"),
    secretAccessKey: env("VAULT_SECRET_ACCESS_KEY"),
    sessionToken: process.env.VAULT_SESSION_TOKEN,
  });
  const rpc = (base: string, token: string, path: string, body: object) =>
    post(
      new URL(path, env(base)).href,
      env(token),
      body,
      base === "DIRECT_URL" ? 20000 : 6000,
    );
  if (process.argv[2] === "verify") {
    const dir = await mkdtemp(tmpdir() + "/verified-");
    try {
      const file = dir + "/vein.db";
      const txid = await restore(null, vault, id, epoch, lineage, file);
      const { after, receipts } = evidence(file);
      await rpc("DIRECTORY", "WATERMARK_TOKEN", "/verified", {
        id,
        epoch,
        txid,
      });
      await rpc("EDGE_URL", "WATERMARK_TOKEN", "/watermark", {
        tenant: id,
        after,
      });
      console.log(
        await maintain(
          new DynamoDBClient({ region: "us-east-2" }),
          id,
          "watermark",
          receipts,
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } else {
    const apply = process.argv[2] === "--apply";
    const dir = "/var/lib/vein-cloud/" + prefix(id, epoch + 1),
      file = dir + "vein.db";
    const r2 = new Bun.S3Client({
      endpoint: env("R2_ENDPOINT"),
      bucket: env("R2_BUCKET"),
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
      region: process.env.REPLICA_REGION ?? "auto",
    });
    const call: Call = (path, b) => {
      if (path === "/attest")
        return rpc("DIRECTORY", "WATERMARK_TOKEN", path, b);
      if (path === "/retire")
        return rpc("GRANT_URL", "BROKER_OPERATOR_TOKEN", path, b);
      if (path === "/status" || path === "/replay")
        return rpc("EDGE_URL", "EDGE_TOKEN", path, b);
      if (path === "/direct-replay")
        return rpc("DIRECT_URL", "EDGE_TOKEN", "/replay", b);
      return rpc(
        "DIRECTORY",
        path === "/staged" ? "HOST_TOKEN" : "OPERATOR_TOKEN",
        path,
        b,
      );
    };
    console.log(
      await failover(
        {
          id,
          epoch,
          lineage,
          host: env("DESTINATION_HOST"),
          version: Number(env("VERSION")),
        },
        file,
        apply,
        call,
        async () => {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const temp = file + "." + crypto.randomUUID();
          try {
            const txid = await restore(
              r2,
              vault,
              id,
              epoch,
              lineage,
              temp,
              true,
            );
            if (await Bun.file(file).exists())
              requireThat((await hash(temp)) === (await hash(file)));
            else await link(temp, file);
            return txid;
          } finally {
            await rm(temp, { force: true });
          }
        },
      ),
    );
  }
}
