import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { cloudHeaders, cloudOrigin, isCloud } from "./cloud.js";

export async function push(
  url: string,
  file: string | undefined,
  expected: string | undefined,
  dryRun: boolean,
  replace = false,
  activate = false,
  retry?: string,
) {
  if (!isCloud(url)) throw Error("Expected Cloud origin");
  const origin = cloudOrigin();
  if (retry && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(retry))
    throw Error("Invalid operation UUID");
  const operation = retry ?? randomUUID();
  const identity = dryRun ? undefined : cloudHeaders();
  const params = new URLSearchParams({ operation, replace: String(replace) });
  let tenant = "";
  async function send(
    action: string,
    body?: Uint8Array<ArrayBuffer>,
    sha256?: string,
  ) {
    const headers = { ...identity! };
    if (tenant) headers["X-Vein-Tenant-Id"] = tenant;
    const response = await fetch(
      origin + "/v1/snapshot/" + action + "?" + params,
      {
        method: "POST",
        redirect: "error",
        body,
        headers: {
          ...headers,
          ...(sha256 && {
            "X-Vein-SHA256": sha256,
            "Content-Type": "application/octet-stream",
          }),
        },
      },
    );
    if (!response.ok) {
      if (action === "status" && retry && response.status === 404) {
        if (replace)
          throw Error(
            "No replacement receipt. Verify the cell before starting another replacement.",
          );
        return null;
      }
      if (
        action === "import" &&
        params.get("offset") === "0" &&
        [404, 425, 503].includes(response.status)
      )
        return null;
      throw Error(
        "Snapshot " +
          action +
          " failed (HTTP " +
          response.status +
          ")" +
          (tenant ? " for " + tenant : ""),
      );
    }
    return (await response.json()) as {
      state?: string;
      tenant?: string;
      offset?: number;
      sha256?: string;
      limit?: number;
    };
  }
  if (activate) {
    if (file || replace || expected || dryRun || retry)
      throw Error("Use vein push --activate --confirm alone");
    const result = await send("activate");
    if (result?.state !== "active") throw Error("Activation failed");
    return result;
  }
  if (!file || !(await stat(file)).isFile()) throw Error("Expected --in FILE");
  const standalone = () => {
    if (["-wal", "-shm", "-journal"].some((s) => existsSync(file + s)))
      throw Error("Use a standalone snapshot without SQLite sidecars");
  };
  standalone();
  const dir = await mkdtemp(join(tmpdir(), "vein-push-"));
  const path = join(dir, "snapshot.db");
  try {
    const hash = createHash("sha256");
    const fd = await open(path, "wx", 0o600);
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(file)) {
        hash.update(chunk);
        bytes += chunk.length;
        await fd.writeFile(chunk);
      }
    } finally {
      await fd.close();
    }
    standalone();
    const sha256 = hash.digest("hex");
    if (expected !== undefined && expected.toLowerCase() !== sha256)
      throw Error("SHA-256 mismatch");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("pragma trusted_schema=off");
      if (
        db.prepare("pragma integrity_check").get()?.integrity_check !== "ok" ||
        db
          .prepare(
            "select 1 from sqlite_schema where name in ('cloud_identity','cloud_receipts','cloud_replay')",
          )
          .get()
      )
        throw Error("Invalid portable SQLite snapshot");
      db.prepare(
        "select id,fn_id,env,status,event_json,steps_json from runs limit 0",
      ).all();
      for (const name of [
        "apps",
        "functions",
        "events",
        "function_events",
        "event_waiters",
        "cron_state",
        "throttle_buckets",
        "realtime_messages",
        "grouped_event_keys",
        "event_runs",
        "event_counter",
      ])
        if (
          !db
            .prepare(
              "select 1 from sqlite_schema where type='table' and name=?",
            )
            .get(name)
        )
          throw Error("Missing Vein table " + name);
    } finally {
      db.close();
    }
    if (dryRun)
      return {
        dryRun,
        origin,
        sha256,
        bytes,
        mode: replace
          ? "replace selected tenant and resume"
          : "new paused cell (uses plan capacity or prepaid funds)",
        tenant: process.env.VEIN_TENANT_ID ?? process.env.VEIN_CLOUD_TENANT_ID,
      };
    params.set("bytes", String(bytes));
    console.error("Import operation " + operation);
    const prepared = await send("prepare");
    if (
      !prepared?.tenant ||
      !prepared.limit ||
      bytes > prepared.limit ||
      replace !== (prepared.tenant === identity!["X-Vein-Tenant-Id"])
    )
      throw Error("Invalid import target");
    tenant = prepared.tenant;
    console.error("Import target " + tenant + " (operation " + operation + ")");
    let offset = 0;
    if (retry) {
      const previous = await send("status");
      if (previous) {
        if (previous.sha256 !== sha256)
          throw Error("Operation belongs to a different snapshot");
        offset = previous.offset ?? 0;
      }
    }
    const deadline = Date.now() + 180000;
    for await (const chunk of createReadStream(path, {
      highWaterMark: 8 * 1024 * 1024,
      start: offset,
    })) {
      params.set("offset", String(offset));
      let receipt;
      do {
        receipt = await send("import", chunk, sha256);
        if (!receipt) await delay(2000);
      } while (!receipt && Date.now() < deadline);
      offset += chunk.length;
      if (receipt?.offset !== offset)
        throw Error("Upload interrupted at byte " + offset);
    }
    for (;;) {
      const result = await send("status");
      if (result?.sha256 !== sha256) throw Error("Invalid import receipt");
      if (result.state === "installing") {
        await delay(2000);
        continue;
      }
      if (result.state !== (replace ? "active" : "paused"))
        throw Error("Import " + result.state);
      return { state: result.state, tenant, sha256, bytes, operation };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
