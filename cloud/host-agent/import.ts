import { importLimit, readBody } from "./body";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { link, rm, writeFile } from "node:fs/promises";
import type { ManagementGrant } from "./export";

// Validate off the lease heartbeat loop. Never execute uploaded SQL or open
// the active engine file. Promotion requires a separate fenced recovery.
if (import.meta.main) {
  const db = new Database(process.argv[2], { readonly: true });
  db.run("PRAGMA trusted_schema=OFF");
  const ok =
    db.query("PRAGMA integrity_check").values()[0]?.[0] === "ok" &&
    db
      .query("select 1 from sqlite_schema where type='table' and name='runs'")
      .get() &&
    !db
      .query(
        "select 1 from sqlite_schema where name in ('cloud_identity','cloud_receipts','cloud_replay')",
      )
      .get();
  db.close();
  process.exit(ok ? 0 : 1);
}

const pending = new Set<string>();
export async function stageImport(req: Request, grant: ManagementGrant) {
  const fail = (status: number) => new Response(null, { status });
  if (grant.scope !== "owner") return fail(403);
  const sha256 = req.headers.get("x-vein-sha256") ?? "";
  if (!/^[a-f0-9]{64}$/.test(sha256)) return fail(400);
  if (pending.has(grant.tenant) || pending.size >= 3) return fail(429);
  pending.add(grant.tenant);
  const destination = grant.file + ".pending-import";
  const temp = destination + "." + randomUUID();
  try {
    const bytes = await readBody(req, importLimit);
    if (!bytes) return fail(413);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      return fail(400);
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    const child = Bun.spawn([process.execPath, import.meta.path, temp], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10000,
      signal: req.signal,
    });
    if ((await child.exited) !== 0) return fail(400);
    if (req.signal.aborted || !grant.active()) return fail(503);
    await link(temp, destination);
    return Response.json({ staged: true, sha256 }, { status: 202 });
  } catch (error: any) {
    return fail(error.code === "EEXIST" ? 409 : 503);
  } finally {
    pending.delete(grant.tenant);
    await rm(temp, { force: true });
  }
}
