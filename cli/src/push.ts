import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cloudHeaders, cloudOrigin, isCloud } from "./cloud.js";

export async function push(
  url: string,
  file: string | undefined,
  expected: string | undefined,
  dryRun: boolean,
) {
  if (!file || !isCloud(url))
    throw Error("Expected --in FILE and a Cloud origin");
  if (["-wal", "-shm", "-journal"].some((s) => existsSync(file + s)))
    throw Error("Use a standalone snapshot without SQLite sidecars");
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024)
    throw Error("Expected a snapshot up to 32 MiB");
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expected !== undefined && expected.toLowerCase() !== sha256)
    throw Error("SHA-256 mismatch");
  // Check precisely the bytes that will be uploaded, independent of later file changes.
  const dir = mkdtempSync(join(tmpdir(), "vein-push-"));
  try {
    const path = join(dir, "snapshot.db");
    writeFileSync(path, bytes, { mode: 0o600 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      if (
        db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
        !db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runs'",
          )
          .get()
      )
        throw Error("Invalid Vein SQLite snapshot");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (dryRun)
    return { dryRun, origin: cloudOrigin(), sha256, bytes: bytes.length };
  const headers = cloudHeaders();
  const response = await fetch(cloudOrigin() + "/v1/snapshot/import", {
    method: "POST",
    redirect: "error",
    body: bytes,
    headers: {
      ...headers,
      "Content-Type": "application/vnd.sqlite3",
      "X-Vein-SHA256": sha256,
    },
  });
  if (response.status !== 202)
    throw Error("Import failed (HTTP " + response.status + ")");
  const receipt = (await response.json()) as {
    sha256: string;
    staged: boolean;
  };
  if (!receipt.staged || receipt.sha256 !== sha256)
    throw Error("Invalid import receipt");
  return { staged: true, tenant: headers["X-Vein-Tenant-Id"], sha256 };
}
