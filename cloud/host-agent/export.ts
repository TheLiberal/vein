import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { digest } from "../route";
import { isId } from "../control-plane/service";
import { inspect } from "./backup";

export type ManagementGrant = {
  tenant: string;
  scope: "read" | "write" | "owner";
  file: string;
  lineage: string;
  active: () => boolean;
  // Bound by the host to this cell and epoch. Event delivery must use the journal.
  dispatch: (path: string, init: RequestInit) => Promise<Response>;
};

const deny = (status: number) => new Response(null, { status });
const exporting = new Set<string>();
let reserved = 0;

// Keep VACUUM and integrity_check off the lease heartbeat event loop.
if (import.meta.main && process.argv[2] === "snapshot") {
  const [, , , source, output, tenant, lineage] = process.argv;
  const db = new Database(source, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout=1000");
    db.run("VACUUM INTO ?", [output]);
  } finally {
    db.close();
  }
  inspect(output, tenant, lineage);
}

async function snapshot(grant: ManagementGrant, signal: AbortSignal) {
  if (exporting.has(grant.tenant) || exporting.size >= 3) return deny(429);
  exporting.add(grant.tenant);
  let budget = 0;
  const release = () => {
    reserved -= budget;
    exporting.delete(grant.tenant);
  };
  let streaming = false;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "vein-export-"));
    const disk = await statfs(dir);
    const size =
      (await stat(grant.file)).size +
      ((await Bun.file(grant.file + "-wal").size) || 0);
    if (disk.bavail * disk.bsize < reserved + size * 2 + 256 * 1024 * 1024)
      return deny(507);
    budget = size * 2;
    reserved += budget;
    const path = join(dir, "vein.db");
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        "snapshot",
        grant.file,
        path,
        grant.tenant,
        grant.lineage,
      ],
      {
        stdout: "ignore",
        stderr: "ignore",
        signal,
        timeout: 120000,
      },
    );
    if ((await child.exited) !== 0) return deny(503);
    const hash = createHash("sha256");
    for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
    if (!grant.active() || signal.aborted) return deny(503);
    const fd = await open(path, "r");
    // A private open descriptor remains valid after unlink on the Linux host.
    const stream = fd.createReadStream({
      signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    });
    stream.once("close", release);
    streaming = true;
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      headers: {
        "Content-Type": "application/vnd.sqlite3",
        "Content-Disposition": 'attachment; filename="vein.db"',
        "Cache-Control": "private, no-store",
        "X-Vein-SHA256": hash.digest("hex"),
      },
    });
  } finally {
    if (!streaming) release();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export type ManagementAuthorizer = (
  tokenDigest: string,
  tenant: string,
) => Promise<ManagementGrant | undefined>;

// Mount with maxRequestBodySize: 131072 and server.timeout(req, 0) for
// snapshots. Proxies must allow time for VACUUM, integrity check and hashing.
// The authority resolves a token digest and requested tenant together. Never
// derive a filename, engine address or privilege from a client header.
export async function managementRequest(
  req: Request,
  authorize: ManagementAuthorizer,
) {
  const tenant = req.headers.get("x-vein-tenant-id") ?? "";
  const token = /^Bearer (\S+)$/.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || !isId(tenant)) return deny(401);
  const grant = await authorize(await digest(token), tenant);
  if (
    !grant ||
    grant.tenant !== tenant ||
    !["read", "write", "owner"].includes(grant.scope)
  )
    return deny(403);
  if (!grant.active()) return deny(503);
  const { pathname, search } = new URL(req.url);
  if (req.method === "GET" && pathname === "/v1/snapshot")
    return grant.scope === "owner" ? snapshot(grant, req.signal) : deny(403);
  const read =
    req.method === "GET" &&
    /^\/(health|metrics|v1\/(apps|events|functions|runs(\/[\w-]+)?))$/.test(
      pathname,
    );
  const preview =
    req.method === "POST" &&
    /^\/v1\/preview\/(cancel-fn|delete-env|replay-failed)$/.test(pathname);
  const write =
    req.method === "POST" &&
    /^\/(api\/v1\/apps\/sync|e\/cloud|v1\/(runs\/[\w-]+\/(cancel|replay)|bulk\/(cancel-fn|delete-env|replay-failed)|realtime\/publish))$/.test(
      pathname,
    );
  if (!read && !preview && !(write && grant.scope !== "read")) return deny(403);
  const body = read ? undefined : await req.arrayBuffer();
  const env = req.headers.get("x-inngest-env");
  if (!grant.active()) return deny(503);
  const result = await grant.dispatch(pathname + search, {
    method: req.method,
    body,
    redirect: "error",
    signal: req.signal,
    headers: {
      "Content-Type": "application/json",
      ...(env && { "X-Inngest-Env": env }),
    },
  });
  return new Response(result.body, {
    status: result.status,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": result.headers.get("content-type") ?? "application/json",
    },
  });
}
