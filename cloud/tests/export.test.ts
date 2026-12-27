import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managementRequest, type ManagementGrant } from "../host-agent/export";
import { digest, signManagementGrant, verifyManagementGrant } from "../route";

const tenant = crypto.randomUUID();
const key = await digest("owner-token");
const request = (path: string, method = "GET", token = "owner-token") =>
  new Request("https://api.vein.run" + path, {
    method,
    headers: { authorization: "Bearer " + token, "X-Vein-Tenant-Id": tenant },
  });
const grant: ManagementGrant = {
  tenant,
  scope: "owner",
  file: "unused",
  lineage: "original",
  active: () => true,
  dispatch: async (path, init) => {
    expect(new Headers(init.headers).has("authorization")).toBeFalse();
    return Response.json({ path });
  },
};
function send(req: Request, overrides: Partial<ManagementGrant> = {}) {
  return managementRequest(req, async (hash, id) =>
    hash === key && id === tenant ? { ...grant, ...overrides } : undefined,
  );
}

test("owner snapshot includes committed WAL data and checks tenant lineage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vein-test-"));
  const file = join(dir, "source.db");
  const db = new Database(file);
  try {
    db.run("pragma journal_mode=WAL");
    db.run("create table cloud_identity(tenant text,lineage text)");
    db.run("insert into cloud_identity values(?,?)", [tenant, grant.lineage]);
    for (const name of [
      "run_claims",
      "cell_fence",
      "cloud_receipts",
      "cloud_replay",
    ]) {
      db.run("create table " + name + "(private_value text)");
      db.run("insert into " + name + " values('sensitive-host-value')");
    }
    db.run("create table runs(id text)");
    db.run("insert into runs values('committed')");
    db.run("begin immediate");
    db.run("insert into runs values('uncommitted')");
    const r = await send(request("/v1/snapshot"), { file });
    expect(r.status).toBe(200);
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect(r.headers.get("x-vein-sha256")).toBe(
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    );
    expect(Buffer.from(bytes).includes("sensitive-host-value")).toBeFalse();
    expect(Buffer.from(bytes).includes(grant.lineage)).toBeFalse();
    expect(db.query("select * from run_claims").values()).toEqual([
      ["sensitive-host-value"],
    ]);
    const copy = Database.deserialize(bytes);
    try {
      expect(
        copy
          .query("select name from sqlite_schema where name like 'cloud_%'")
          .values(),
      ).toEqual([]);
      expect(copy.query("select * from run_claims").values()).toEqual([]);
      expect(copy.query("select * from cell_fence").values()).toEqual([]);
      expect(copy.query("select * from runs").values()).toEqual([
        ["committed"],
      ]);
    } finally {
      copy.close();
    }
    expect(
      (await send(request("/v1/snapshot"), { file, lineage: "other" })).status,
    ).toBe(503);
  } finally {
    db.close();
    await rm(dir, { recursive: true });
  }
});

test("rejects foreign, inactive and underprivileged grants and unknown operations", async () => {
  const req = request("/v1/snapshot");
  expect((await send(request("/v1/snapshot", "GET", "wrong"))).status).toBe(
    403,
  );
  expect((await send(req, { tenant: crypto.randomUUID() })).status).toBe(403);
  expect((await send(req, { active: () => false })).status).toBe(503);
  for (const scope of ["read", "write"] as const)
    expect((await send(req, { scope })).status).toBe(403);
  expect(
    (await send(request("/v1/runs/x/cancel", "POST"), { scope: "read" }))
      .status,
  ).toBe(403);
  expect(
    (await send(request("/v1/preview/cancel-fn", "POST"), { scope: "read" }))
      .status,
  ).toBe(200);
  expect(
    (await send(request("/v1/runs/x/cancel", "POST"), { scope: "write" }))
      .status,
  ).toBe(200);
  expect((await send(request("/v1/secret"))).status).toBe(403);
});

test("a busy tenant cannot monopolize export slots or open multiple copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vein-export-concurrent-"));
  const ids = [tenant, crypto.randomUUID()];
  const serve = (id: string) =>
    managementRequest(
      new Request("https://api.vein.run/v1/snapshot", {
        headers: {
          authorization: "Bearer owner-token",
          "X-Vein-Tenant-Id": id,
        },
      }),
      async () => ({ ...grant, tenant: id, file: join(dir, id) }),
    );
  try {
    for (const id of ids) {
      const db = new Database(join(dir, id));
      db.run("create table cloud_identity(tenant text,lineage text)");
      db.run("insert into cloud_identity values(?,?)", [id, grant.lineage]);
      db.run("create table payload as select zeroblob(2097152) as data");
      db.close();
    }
    const a = await serve(ids[0]);
    expect(a.status).toBe(200);
    expect((await serve(ids[0])).status).toBe(429);
    const b = await serve(ids[1]);
    expect(b.status).toBe(200);
    await a.body!.cancel();
    await b.body!.cancel();
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("every mutation is denied to readers and dispatch is fenced after reading the body", async () => {
  for (const path of [
    "/api/v1/apps/sync",
    "/e/cloud",
    "/v1/runs/run-1/replay",
    "/v1/runs/run-1/cancel",
    "/v1/bulk/cancel-fn",
    "/v1/bulk/delete-env",
    "/v1/bulk/replay-failed",
    "/v1/realtime/publish",
  ]) {
    expect((await send(request(path, "POST"), { scope: "read" })).status).toBe(
      403,
    );
    expect((await send(request(path, "POST"), { scope: "write" })).status).toBe(
      200,
    );
  }
  let checks = 0;
  expect(
    (await send(request("/e/cloud", "POST"), { active: () => ++checks === 1 }))
      .status,
  ).toBe(503);
  expect((await send(new Request("https://api.vein.run/health"))).status).toBe(
    401,
  );
  for (const path of [
    "/metrics",
    "/health",
    "/v1/apps",
    "/v1/functions",
    "/v1/events",
    "/v1/runs",
    "/v1/runs/run-1",
  ]) {
    const response = await send(request(path + "?cursor=123"), {
      scope: "read",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: path + "?cursor=123" });
  }
});

test("blank environments fail closed and aborted or missing exports release their slot", async () => {
  const write = request("/e/cloud", "POST");
  write.headers.set("X-Inngest-Env", "   ");
  expect((await send(write)).status).toBe(400);
  const controller = new AbortController();
  controller.abort();
  const aborted = new Request(request("/v1/snapshot"), {
    signal: controller.signal,
  });
  expect((await send(aborted, { file: import.meta.path })).status).toBe(503);
  expect(
    (
      await send(request("/v1/snapshot"), {
        file: import.meta.path + ".missing",
      })
    ).status,
  ).toBe(503);
});

test("signed management grants bind tenant, epoch, scope and expiry", async () => {
  const admin = "a".repeat(64);
  const grant = await signManagementGrant(
    { tenant, epoch: 3, scope: "owner", expires: Date.now() + 30000 },
    admin,
  );
  expect(await verifyManagementGrant(grant, tenant, 3, admin)).toBe("owner");
  expect(await verifyManagementGrant(grant, tenant, 4, admin)).toBeNull();
  expect(await verifyManagementGrant(grant, crypto.randomUUID(), 3, admin)).toBeNull();
  expect(await verifyManagementGrant(grant, tenant, 3, "b".repeat(64))).toBeNull();
  expect(await verifyManagementGrant(grant + "0", tenant, 3, admin)).toBeNull();
  const expired = await signManagementGrant(
    { tenant, epoch: 3, scope: "read", expires: Date.now() - 1000 },
    admin,
  );
  expect(await verifyManagementGrant(expired, tenant, 3, admin)).toBeNull();
});

test("dispatch controls require a live write grant for this tenant", async () => {
  for (const path of ["/v1/functions/pause", "/v1/functions/unpause", "/v1/runs/r-1/rewind"]) {
    const target = path.endsWith("rewind") ? { stepId: "s" } : { functionId: "f" };
    const post = (body: unknown = { env: "dev", ...target }) =>
      new Request(request(path, "POST"), { body: JSON.stringify(body) });
    for (const invalid of [target, { env: "dev" }, { env: " ", ...target }, { env: "dev", ...target, extra: true }])
      expect((await send(post(invalid))).status).toBe(400);
    expect((await send(request(path))).status).toBe(403);
    expect((await send(post(), { scope: "read" })).status).toBe(403);
    expect((await send(post(), { tenant: crypto.randomUUID() })).status).toBe(403);
    expect((await send(post(), { active: () => false })).status).toBe(503);
    expect(await (await send(post(), { scope: "write" })).json()).toEqual({ path });
  }
  for (const path of ["/v1/functions/resume", "/v1/runs/a/b/rewind", "/v1/runs/%2F/rewind"])
    expect((await send(request(path, "POST"))).status).toBe(403);
});

test("owner imports validate bytes, fence publication and never overwrite a database", async () => {
  const dir = await mkdtemp(join(tmpdir(),"vein-stage-"));
  const file = join(dir,"live.db");
  const db = new Database(":memory:");
  db.run("create table runs(id text)");
  const bytes = db.serialize();
  db.close();
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  function upload(scope: ManagementGrant["scope"], sha = hash, body = bytes) {
    const req = new Request(request("/v1/snapshot/import","POST"),{body: Uint8Array.from(body)});
    req.headers.set("x-vein-sha256",sha);
    return send(req,{scope,file});
  }
  try {
    expect((await upload("read")).status).toBe(403);
    expect((await upload("write")).status).toBe(403);
    expect((await upload("owner","0".repeat(64))).status).toBe(400);
    const bad = Buffer.from("invalid");
    expect((await upload("owner",new Bun.CryptoHasher("sha256").update(bad).digest("hex"),bad)).status).toBe(400);
    expect((await upload("owner")).status).toBe(202);
    expect((await upload("owner")).status).toBe(409);
    expect(await Bun.file(file).exists()).toBeFalse();
    expect(await Bun.file(file+".pending-import").bytes()).toEqual(new Uint8Array(bytes));
  } finally { await rm(dir,{recursive:true}); }
});
