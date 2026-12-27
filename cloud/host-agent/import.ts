import { createHash } from "node:crypto";
import { open, rm, statfs } from "node:fs/promises";
import { isId } from "../control-plane/service";
import { importLimit } from "./body";
import type { ManagementGrant } from "./export";
import type { ImportPolicy } from "../route";

export type ImportRuntime = {
  path: string;
  install: (source: string, replace: boolean) => Promise<boolean>;
  activate: () => Promise<void>;
};
type Upload = {
  policy: ImportPolicy;
  sha256: string;
  offset: number;
  hash: ReturnType<typeof createHash>;
  path: string;
  busy: boolean;
  state:
    "uploading" | "installing" | "active" | "paused" | "failed" | "rolled-back";
  expiry?: Timer;
  reserved: number;
};
const jobs = new Map<string, Upload>();
const fail = (status: number) => new Response(null, { status });
function expire(id: string, job: Upload) {
  job.expiry = setTimeout(() => {
    if (jobs.get(id) === job) {
      jobs.delete(id);
      if (job.state === "uploading")
        void rm(job.path, { force: true }).catch(() => {});
    }
  }, 1800000);
  job.expiry.unref();
}
export function importStatus(id: string, operation: string) {
  const job = jobs.get(id);
  if (!job || job.policy.operation !== operation) return fail(404);
  return Response.json({
    state: job.state,
    sha256: job.sha256,
    offset: job.offset,
  });
}

export async function stageImport(req: Request, grant: ManagementGrant) {
  const policy = grant.importPolicy,
    runtime = grant.importRuntime,
    id = grant.tenant;
  if (grant.scope !== "owner" || !policy || !runtime) return fail(403);
  const url = new URL(req.url);
  if (url.pathname !== "/v1/snapshot/" + policy.action) return fail(403);
  if (policy.action === "status") return importStatus(id, policy.operation);
  if (policy.action === "activate") {
    try {
      await runtime.activate();
      const last = jobs.get(id);
      if (last?.state === "paused") last.state = "active";
      return Response.json({ state: "active" });
    } catch {
      return fail(409);
    }
  }
  const sha256 = req.headers.get("x-vein-sha256") ?? "";
  const offset = Number(url.searchParams.get("offset"));
  if (
    !isId(policy.operation) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(policy.bytes) ||
    policy.bytes <= 0 ||
    !Number.isSafeInteger(policy.limit) ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    return fail(400);
  if (policy.bytes > policy.limit) return fail(413);
  let job = jobs.get(id);
  if (job?.busy || job?.state === "installing") return fail(409);
  if (!job || job.policy.operation !== policy.operation) {
    if (offset !== 0 || job?.state === "uploading") return fail(409);
    if (
      [...jobs.values()].filter((j) =>
        ["uploading", "installing"].includes(j.state),
      ).length >= 3
    )
      return fail(429);
    job = {
      policy,
      sha256,
      offset: 0,
      hash: createHash("sha256"),
      path: runtime.path,
      busy: false,
      state: "uploading",
      reserved: 0,
    };
    jobs.set(id, job);
  }
  if (
    job.state !== "uploading" ||
    job.offset !== offset ||
    job.sha256 !== sha256 ||
    job.path !== runtime.path ||
    job.policy.bytes !== policy.bytes ||
    job.policy.replace !== policy.replace
  )
    return fail(409);
  job.busy = true;
  clearTimeout(job.expiry);
  let accepted = false;
  try {
    if (!offset) {
      const disk = await statfs(grant.file);
      const live =
        Bun.file(grant.file).size + (Bun.file(grant.file + "-wal").size || 0);
      const other = [...jobs.values()].reduce(
        (sum, entry) => sum + entry.reserved,
        0,
      );
      job.reserved = 4 * (policy.bytes + live);
      if (disk.bavail * disk.bsize < other + job.reserved + 1024 ** 3)
        return fail(507);
      await rm(job.path, { force: true });
    }
    const fd = await open(job.path, offset ? "a" : "wx", 0o600);
    try {
      if ((await fd.stat()).size !== offset) return fail(409);
      const reader = req.body?.getReader();
      if (!reader) return fail(400);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!grant.active()) return fail(503);
        if (
          job.offset + value.length >
          Math.min(offset + importLimit, policy.bytes)
        )
          return fail(413);
        await fd.writeFile(value);
        job.hash.update(value);
        job.offset += value.length;
      }
      if (job.offset === offset) return fail(400);
      if (job.offset === policy.bytes) await fd.sync();
    } finally {
      await fd.close();
    }
    if (job.offset === policy.bytes) {
      if (job.hash.digest("hex") !== sha256) return fail(400);
      if (!grant.active() || req.signal.aborted) return fail(503);
      job.state = "installing";
      const current = job;
      void runtime
        .install(job.path, policy.replace)
        .then((ok) => {
          current.state = ok
            ? policy.replace
              ? "active"
              : "paused"
            : "rolled-back";
        })
        .catch(() => {
          current.state = "failed";
        })
        .finally(async () => {
          await rm(current.path, { force: true }).catch(() => {});
          current.reserved = 0;
          current.busy = false;
          expire(id, current);
        });
    }
    accepted = true;
    return Response.json(
      { offset: job.offset, state: job.state },
      { status: 202 },
    );
  } catch {
    return fail(503);
  } finally {
    if (!accepted) {
      await rm(job.path, { force: true }).catch(() => {});
      jobs.delete(id);
    } else if (job.state === "uploading") {
      job.busy = false;
      expire(id, job);
    }
  }
}
