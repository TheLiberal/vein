import { vaultWriter } from "./vault";
import { Database } from "bun:sqlite";
import { mirror, prefix, restore } from "./backup";
function required(name: string) {
  const v = process.env[name];
  if (!v) throw Error("Missing " + name);
  return v;
}
const vaultOnly =
  process.argv[2] === "restore" && process.argv[3] === "--vault-only";
const r2 = vaultOnly
  ? null
  : new Bun.S3Client({
      endpoint: required("R2_ENDPOINT"),
      bucket: required("R2_BUCKET"),
      accessKeyId: required("R2_ACCESS_KEY_ID"),
      secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
      region: process.env.REPLICA_REGION ?? "auto",
    });
const vault = new Bun.S3Client({
  bucket: required("VAULT_BUCKET"),
  region: "us-east-2",
});
const id = required("TENANT"),
  epoch = Number(required("EPOCH")),
  path = prefix(id, epoch);
if (process.argv[2] === "restore") {
  console.log(
    "Restored txid",
    await restore(
      r2,
      vault,
      id,
      epoch,
      required("LINEAGE"),
      required("DESTINATION"),
    ),
  );
} else {
  if (!r2) throw Error();
  const writer = vaultWriter(required("VAULT_BUCKET"));
  const db = new Database(required("CHECKPOINT"), { create: true });
  const endpoint = new URL("/backup", required("DIRECTORY"));
  if (endpoint.protocol !== "https:") throw Error("HTTPS required");
  let failures = 0,
    unreported = false;
  for (;;) {
    const start = Date.now();
    try {
      if (await mirror(r2, writer, path, db)) unreported = true;
      if (unreported) {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            authorization: "Bearer " + required("MIRROR_TOKEN"),
            "content-type": "application/json",
          },
          body: JSON.stringify({ id, epoch }),
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) throw Error();
        unreported = false;
      }
      failures = 0;
    } catch {
      console.error("Mirror or backup report failed", id, epoch);
      if (++failures >= 3) throw Error("Mirror unhealthy");
    }
    await Bun.sleep(Math.max(1000, 60000 - (Date.now() - start)));
  }
}
