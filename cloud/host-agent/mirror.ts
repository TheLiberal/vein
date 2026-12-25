import { Database } from "bun:sqlite";
import { mirror, prefix, restore } from "./backup";
function required(name: string) {
  const v = process.env[name];
  if (!v) throw Error("Missing " + name);
  return v;
}
const r2 = new Bun.S3Client({
  endpoint: required("R2_ENDPOINT"),
  bucket: required("R2_BUCKET"),
  accessKeyId: required("R2_ACCESS_KEY_ID"),
  secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
  region: "auto",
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
  const db = new Database(required("CHECKPOINT"), { create: true });
  for (;;) {
    const start = Date.now();
    try {
      if (await mirror(r2, vault, path, db)) {
        const res = await fetch(new URL("/backup", required("DIRECTORY")), {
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
      }
    } catch {
      console.error("Mirror or backup report failed", id, epoch);
    }
    await Bun.sleep(Math.max(1000, 60000 - (Date.now() - start)));
  }
}
