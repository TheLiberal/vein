import { readBody } from "./body";
import { stageImport } from "./import";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { digest, dispatchControl } from "../route";
import { isId } from "../control-plane/service";
import { inspect } from "./backup";

export type ManagementGrant = {
  tenant: string;
  importRuntime?: import("./import").ImportRuntime;
  importPolicy?: import("../route").ImportPolicy;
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
  const [, , , source, output, tenant] = process.argv;
  const lineage = await Bun.stdin.text();
  if (!lineage) throw Error("Missing database lineage");
  const scratch = output + ".private";
  const db = new Database(source, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout=1000");
    db.run("VACUUM INTO ?", [scratch]);
  } finally {
    db.close();
  }
  inspect(scratch, tenant, lineage);
  // Rebuild from the private copy so even free pages cannot carry live
  // worker tokens or host recovery metadata into the portable file.
  const copy = new Database(scratch, { readwrite: true, create: false });
  try {
    copy.run("PRAGMA journal_mode=DELETE");
    for (const table of ["cloud_identity", "cloud_receipts", "cloud_replay"])
      copy.run("DROP TABLE IF EXISTS " + table);
    for (const table of ["cell_fence", "run_claims"]) {
      if (
        copy
          .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
          .get(table)
      )
        copy.run("DELETE FROM " + table);
    }
    copy.run("VACUUM INTO ?", [output]);
  } finally {
    copy.close();
  }
}

async function snapshot(grant: ManagementGrant, signal: AbortSignal) {
  if (exporting.has(grant.tenant) || exporting.size >= 3) return deny(429);
  exporting.add(grant.tenant);
  let budget = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    reserved -= budget;
    exporting.delete(grant.tenant);
  };
  let streaming = false;
  let fd: Awaited<ReturnType<typeof open>> | undefined;
  let stream: Readable | undefined;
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
    if (signal.aborted || !grant.active()) return deny(503);
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        "snapshot",
        grant.file,
        path,
        grant.tenant,
      ],
      {
        stdin: Buffer.from(grant.lineage),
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
    fd = await open(path, "r");
    // A private open descriptor remains valid after unlink on the Linux host.
    stream = fd.createReadStream({
      signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    });
    stream.once("close", release);
    const response = new Response(
      Readable.toWeb(stream) as unknown as ReadableStream,
      {
        headers: {
          "Content-Type": "application/vnd.sqlite3",
          "Content-Disposition": 'attachment; filename="vein.db"',
          "Cache-Control": "private, no-store",
          "X-Vein-SHA256": hash.digest("hex"),
        },
      },
    );
    streaming = true;
    return response;
  } catch {
    return deny(503);
  } finally {
    if (!streaming) {
      stream?.destroy();
      await fd?.close().catch(() => undefined);
      release();
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export type ManagementAuthorizer = (
  tokenDigest: string,
  tenant: string,
) => Promise<ManagementGrant | undefined>;

// Mount with maxRequestBodySize: importLimit and server.timeout(req, 0) for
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
  if (req.method === "POST" && pathname.startsWith("/v1/snapshot/"))
    return stageImport(req,grant);
  if (req.method === "GET" && pathname === "/v1/snapshot")
    return grant.scope === "owner" ? snapshot(grant, req.signal) : deny(403);
  const read =
    req.method === "GET" &&
    /^\/(health|metrics|v1\/(apps|events|functions|runs(\/[\w-]+(\/logs|\/steps\/[^/]+)?)?))$/.test(
      pathname,
    );
  const preview =
    req.method === "POST" &&
    /^\/v1\/preview\/(cancel-fn|delete-env|replay-failed)$/.test(pathname);
  const write =
    req.method === "POST" &&
    (dispatchControl(pathname) ||
      /^\/(api\/v1\/apps\/sync|e\/cloud|v1\/(runs\/[\w-]+\/(cancel|replay)|bulk\/(cancel-fn|delete-env|replay-failed)|realtime\/publish))$/.test(
        pathname,
      ));
  if (!read && !preview && !(write && grant.scope !== "read")) return deny(403);
  const payload = read ? undefined : await readBody(req, 1048576);
  if (payload === null) return deny(413);
  let body = payload && Uint8Array.from(payload).buffer;
  if (dispatchControl(pathname)) {
    if (search || req.headers.has("x-inngest-env") || !body || body.byteLength > 8192)
      return deny(400);
    const field = pathname.endsWith("/rewind") ? "stepId" : "functionId";
    try {
      const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      const valid = (value: unknown) =>
        typeof value === "string" && value.length > 0 && [...value].length <= 256 &&
        value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
      if (Object.keys(input).length !== 2 || !valid(input.env) ||
          input.env === "." || input.env === ".." || !valid(input[field]))
        return deny(400);
      // Forward exactly the validated scope, even for duplicate JSON keys.
      body = new TextEncoder().encode(JSON.stringify({ env: input.env, [field]: input[field] })).buffer;
    } catch {
      return deny(400);
    }
  }
  const env = req.headers.get("x-inngest-env");
  if (
    env !== null &&
    (!env.trim() || env.includes(",") || env === "." || env === "..")
  )
    return deny(400);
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
