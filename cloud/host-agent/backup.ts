import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, writeFile, link, rm } from "node:fs/promises";
import { isId } from "../control-plane/service";
export function prefix(id: string, epoch: number) {
  if (!isId(id) || !Number.isSafeInteger(epoch) || epoch < 1)
    throw Error("invalid epoch");
  return "tenants/" + id + "/epoch-" + epoch + "/";
}
const segment = /^ltx\/[0-9]\/[a-f0-9]{16}-[a-f0-9]{16}\.ltx$/;
async function* list(client: Bun.S3Client, path: string) {
  let next: string | undefined;
  do {
    const page = await client.list({ prefix: path, continuationToken: next });
    for (const obj of page.contents ?? []) yield obj;
    next = page.nextContinuationToken;
  } while (next);
}
export async function mirror(
  r2: Bun.S3Client,
  vault: Bun.S3Client,
  path: string,
  checkpoint: Database,
) {
  checkpoint.run(
    "create table if not exists copies(name text primary key,etag text)",
  );
  const files: Record<string, string> = {};
  const copied: { key: string; eTag?: string }[] = [];
  let bytes = 0;
  for await (const obj of list(r2, path)) {
    const name = obj.key.slice(path.length);
    if (!segment.test(name)) continue;
    const old = checkpoint
      .query("select etag from copies where name=?")
      .get(obj.key) as { etag: string } | null;
    if (old) {
      if (old.etag !== obj.eTag) throw Error("mutable segment");
      continue;
    }
    if (!obj.eTag || !obj.size) throw Error("missing metadata");
    bytes += obj.size;
    if (bytes > 128 * 1024 * 1024) throw Error("mirror capacity exceeded");
    files[name] = Buffer.from(await r2.file(obj.key).arrayBuffer()).toString(
      "base64",
    );
    copied.push(obj);
  }
  if (!copied.length) return false;
  await vault.write(
    path + Date.now() + "-" + crypto.randomUUID() + ".json",
    JSON.stringify({ path, files }),
  );
  checkpoint.transaction(() => {
    for (const obj of copied)
      checkpoint.run("insert into copies values(?,?)", [obj.key, obj.eTag!]);
  })();
  return true;
}
export function inspect(file: string, id: string, lineage: string) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    const identity = db.query("select * from cloud_identity").all() as any[];
    if (
      identity.length !== 1 ||
      identity[0].tenant !== id ||
      identity[0].lineage !== lineage ||
      JSON.stringify(db.query("pragma integrity_check").values()) !== '[["ok"]]'
    )
      throw Error("invalid database");
  } finally {
    db.close();
  }
}
export async function stage(
  r2: Bun.S3Client,
  vault: Bun.S3Client,
  path: string,
  dir: string,
) {
  const save = async (source: string, name: string, data: Buffer) => {
    if (!segment.test(name)) throw Error("bad segment");
    const file = dir + "/" + source + "/" + name;
    await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    if (await Bun.file(file).exists()) {
      if (!data.equals(Buffer.from(await Bun.file(file).arrayBuffer())))
        throw Error("conflicting segment");
    } else await writeFile(file, data, { flag: "wx" });
  };
  for await (const obj of list(r2, path)) {
    const name = obj.key.slice(path.length);
    if (segment.test(name))
      await save("r2", name, Buffer.from(await r2.file(obj.key).arrayBuffer()));
  }
  for await (const obj of list(vault, path)) {
    const bundle = await vault.file(obj.key).json();
    if (bundle.path !== path) throw Error("foreign bundle");
    for (const [name, data] of Object.entries(bundle.files))
      await save("vault", name, Buffer.from(String(data), "base64"));
  }
}
async function litestream(...args: string[]) {
  const p = Bun.spawn(["litestream", ...args], { stderr: "ignore" });
  const result = await new Response(p.stdout).text();
  if (await p.exited) throw Error("invalid LTX history");
  return JSON.parse(result);
}
export async function candidate(
  dir: string,
  id: string,
  lineage: string,
  target?: string,
) {
  const url = "file://" + dir;
  const files = await litestream("ltx", "-level", "all", "-json", url);
  const latest =
    target ??
    files
      .map((f: any) => f.max_txid)
      .sort()
      .at(-1);
  if (!latest) throw Error("empty history");
  const file = dir + "-" + crypto.randomUUID() + ".db";
  const result = await litestream(
    "restore",
    "-json",
    "-txid",
    latest,
    "-o",
    file,
    url,
  );
  if (result.txid !== latest) throw Error("incomplete restore");
  inspect(file, id, lineage);
  return { dir, file, txid: latest as string };
}
export async function choose(dir: string, id: string, lineage: string) {
  const results = await Promise.allSettled(
    ["r2", "vault"].map((s) => candidate(dir + "/" + s, id, lineage)),
  );
  const valid = results
    .flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
    .sort((a, b) => a.txid.localeCompare(b.txid));
  const best = valid.at(-1);
  if (!best) throw Error("no valid restore");
  if (valid.length === 2) {
    const older = valid[0];
    const overlap = await candidate(best.dir, id, lineage, older.txid);
    const hash = async (file: string) => {
      const h = new Bun.CryptoHasher("sha256");
      for await (const chunk of Bun.file(file).stream()) h.update(chunk);
      return h.digest("hex");
    };
    if ((await hash(overlap.file)) !== (await hash(older.file)))
      throw Error("divergent history");
  }
  return best;
}
export async function restore(
  r2: Bun.S3Client,
  vault: Bun.S3Client,
  id: string,
  epoch: number,
  lineage: string,
  destination: string,
) {
  const dir = await mkdtemp(destination + ".restore-");
  try {
    await stage(r2, vault, prefix(id, epoch), dir);
    const best = await choose(dir, id, lineage);
    await link(best.file, destination);
    return best.txid;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
