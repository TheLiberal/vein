import { expect, test } from "bun:test";
import { fleet } from "./dr";
import { uuid } from "../control-plane/service";
import { maintain } from "../edge-gateway/direct";
import { digest } from "../route";
import { alarms, retentionSeconds } from "../edge-gateway/retention";
test("catalog independent quorum, grant scope, isolation and permanent epoch seal", async () => {
  const {
    target,
    proof,
    grant,
    retire,
    expire,
    service,
    quorum,
    voters,
    session,
    adapter,
    token,
    standby,
    db,
  } = await fleet();
  const { id } = target;
  await expect(grant(standby)).rejects.toThrow();
  await expect(grant(token, 2)).rejects.toThrow();
  await expect(grant(uuid())).rejects.toThrow();
  expect((await retire(target, token)).status).toBe(403);
  expect((await retire(target)).ok).toBeFalse();
  const first = voters[0].query,
    second = voters[1].query,
    query = service.db.query;
  const offline = async () => {
    throw Error("offline");
  };
  await first("update votes set expires=now()");
  service.db.query = offline;
  voters[0].query = offline;
  await quorum.renew(id, 1, "iad", session);
  await grant();
  voters[0].query = first;
  await quorum.renew(id, 1, "iad", session);
  expect(
    (await first("select expires>clock_timestamp() live from votes"))[0].live,
  ).toBeTrue();
  voters[1].query = offline;
  await quorum.renew(id, 1, "iad", session);
  voters[0].query = offline;
  await expect(quorum.renew(id, 1, "iad", session)).rejects.toMatchObject({
    status: 503,
  });
  await expect(grant()).rejects.toThrow();
  voters[0].query = first;
  voters[1].query = second;
  service.db.query = query;
  await expire();
  await expect(quorum.renew(id, 1, "iad", session)).rejects.toMatchObject({
    status: 503,
  });
  await expect(
    service.heartbeat(id, "iad", 1, session, false, uuid()),
  ).rejects.toMatchObject({ status: 409 });
  await service.heartbeat(id, "iad", 1, session, false, proof);
  await service.heartbeat(id, "iad", 1, session, true, proof);
  await service.db.query("update leases set pending_digest=null");
  await expire();
  await expect(
    service.heartbeat(id, "iad", 1, session, false, proof),
  ).rejects.toMatchObject({ status: 409 });
  expect(await (await retire(target)).json()).toEqual({ retired: true });
  expect(adapter.keys.size).toBe(0);
  await expect(grant()).rejects.toThrow();
  await expect(quorum.claim(id, 1, "iad", session)).rejects.toMatchObject({
    status: 503,
  });
  db.close();
}, 30000);
test("Ohio TTL requires both successful delivery and a matching vault receipt", async () => {
  const payload = JSON.stringify({ name: "event" });
  const items = ["pending", "mismatch", "safe"].map((id) => ({
    id: { S: id },
    payload: { S: payload },
    ...(id !== "pending" ? { delivered: { N: "123" } } : {}),
  }));
  const writes: any[] = [];
  const client = {
    send: async ({ input }: any) =>
      input.Key ? writes.push(input) : { Items: items },
  };
  const status = await maintain(
    client as any,
    uuid(),
    "watermark",
    new Map([
      ["pending", await digest(payload)],
      ["mismatch", "bad"],
      ["safe", await digest(payload)],
    ]),
  );
  expect(status.pending).toBe(1);
  expect(writes.length).toBe(1);
  expect(writes[0].Key.id.S).toBe("safe");
  expect(writes[0].ExpressionAttributeValues[":ttl"].N).toBe(
    String(123 + retentionSeconds),
  );
  expect(alarms(10000, 1024 ** 3)).toEqual({ storage: true, backlog: true });
});
import { Journal } from "../edge-gateway/worker";
import { Database } from "bun:sqlite";
import { receipt } from "../host-agent/receipts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
test("pruning protects pending, quarantined, recent and unverified rows and preserves high sequence", async () => {
  const db = new Database(":memory:");
  const sql = {
    exec: (query: string, ...args: any[]) => {
      const rows = db.query(query).all(...args);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const storage = {
    sql,
    transactionSync: (f: () => void) => db.transaction(f)(),
    get: async () => "test",
    setAlarm: async () => {},
  };
  const journal = new Journal({ storage } as any, {} as any);
  db.run(
    "insert into events(seq,delivered,sent) values(1,1,1),(2,-1,1),(3,1,?),(4,1,1)",
    [Date.now()],
  );
  db.run("update progress set high=4,watermark=3");
  await journal.alarm();
  expect(db.query("select seq from events order by seq").values()).toEqual([
    [2],
    [3],
    [4],
  ]);
  db.run("insert into events(seq,delivered,sent) values(5,0,1)");
  db.run("update progress set high=5,watermark=5");
  await journal.alarm();
  expect(db.query("select seq from events order by seq").values()).toEqual([
    [2],
    [3],
    [5],
  ]);
  expect(db.query("select high,pruned from progress").values()).toEqual([
    [5, 4],
  ]);
  db.close();
});
test("receipt cursor crosses a durable quarantine range but never skips pending predecessors", async () => {
  const root = await mkdtemp(tmpdir() + "/receipt-");
  try {
    const file = root + "/test.db";
    const db = new Database(file, { create: true });
    receipt(file, "one", "a", 1, true);
    receipt(file, "four", "b", 4, true, 3);
    expect(db.query("select max(seq) from cloud_replay").values()).toEqual([
      [1],
    ]);
    receipt(file, "three", "c", 3, true, 1);
    expect(db.query("select max(seq) from cloud_replay").values()).toEqual([
      [3],
    ]);
    db.close();
  } finally {
    await rm(root, { recursive: true });
  }
});
import { renewAcross, stopReplica } from "../host-agent/agent";
test("rolling control restart and slow replica shutdown", async () => {
  for (const down of ["iad", "ord"]) {
    expect(
      await renewAcross(["iad", "ord"], async (host) => {
        if (host === down) throw Error("offline");
        return 2;
      }),
    ).toBe(2);
  }
  const child = Bun.spawn(
    ["sh", "-c", "trap '' TERM; echo ready; exec sleep 30"],
    { stdout: "pipe" },
  );
  await child.stdout.getReader().read();
  await stopReplica(child);
  expect(child.signalCode).toBe("SIGKILL");
});
test("lost bootstrap response is retryable only by the pending owner", async () => {
  const { local } = await import("../control-plane/db");
  const { Service } = await import("../control-plane/service");
  const db = await local(),
    session = uuid();
  await db.query("insert into accounts values('test',2900)");
  const s = new Service(db, uuid(), uuid(), { iad: "https://a.test" });
  const { tenant } = await s.provision("test", "test", uuid());
  await s.heartbeat(tenant, "iad", 1, session);
  await s.bootstrap(tenant, session, "iad");
  await s.bootstrap(tenant, session, "iad");
  await expect(s.bootstrap(tenant, uuid(), "iad")).rejects.toMatchObject({
    status: 409,
  });
  await s.heartbeat(tenant, "iad", 1, session, true);
  await expect(s.bootstrap(tenant, session, "iad")).rejects.toMatchObject({
    status: 409,
  });
}, 15000);
test("interrupted bootstrap cannot publish a partial identity or replace a file", async () => {
  const { initialize } = await import("../host-agent/agent");
  const root = await mkdtemp(tmpdir() + "/init-");
  try {
    const file = root + "/vein.db",
      pending = root + "/pending",
      id = uuid();
    await Bun.write(pending + ".init-orphan", "partial");
    await initialize(file, id, "first", pending);
    await expect(
      initialize(file, id, "replacement", pending),
    ).rejects.toThrow();
    const db = new Database(file, { readonly: true });
    expect(db.query("select * from cloud_identity").values()).toEqual([
      [id, "first"],
    ]);
    db.close();
  } finally {
    await rm(root, { recursive: true });
  }
});
import { STS } from "../grant-broker/sts";
import { R2 } from "../grant-broker/broker";
import { prefix } from "../host-agent/backup";
test("provider grant bounds and STS session policy cannot cross an epoch", async () => {
  const path = prefix(uuid(), 1);
  let policy: any;
  const adapter = new STS("test-replica", "test-role", {
    send: async (command: any) => {
      policy = JSON.parse(command.input.Policy);
      return {
        Credentials: {
          AccessKeyId: uuid(),
          SecretAccessKey: uuid(),
          SessionToken: uuid(),
          Expiration: new Date(Date.now() + 900000),
        },
      };
    },
  } as any);
  await adapter.mint(path);
  expect(policy.Statement[0].Condition.StringLike["s3:prefix"]).toBe(
    path + "*",
  );
  expect(policy.Statement[1].Resource).toBe(
    "arn:aws:s3:::test-replica/" + path + "*",
  );
  for (const provider of [new R2(), adapter]) {
    expect(await provider.revoke(path, Date.now() + 60000)).toBeFalse();
    expect(await provider.revoke(path, Date.now() - 1)).toBeTrue();
  }
});
import { assignSlot } from "../host-agent/agent";
test("slot reassignment includes private SQLite sidecars", async () => {
  const dir = (await mkdtemp(tmpdir() + "/reassign-")) + "/";
  try {
    const paths = ["", "-shm", "-wal", "-journal"].map(
      (s) => dir + "vein.db" + s,
    );
    for (const path of paths) await Bun.write(path, "data");
    const seen = new Set<string>();
    await assignSlot(dir, 60002, async (path, uid, gid) => {
      expect([uid, gid]).toEqual([60002, 60002]);
      seen.add(String(path));
    });
    expect(seen).toEqual(new Set([...paths, dir]));
  } finally {
    await rm(dir, { recursive: true });
  }
});
test("retention alarm cannot supersede a replay paused before its SQLite write", async () => {
  const db = new Database(":memory:");
  const paused = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const times: number[] = [];
  const storage = {
    sql: {
      exec: (query: string, ...args: any[]) => {
        const rows = db.query(query).all(...args);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    transactionSync: (fn: () => void) => db.transaction(fn)(),
    get: async () => undefined as unknown,
    put: async () => {
      paused.resolve();
      await resume.promise;
    },
    setAlarm: async (t: number) => {
      times.push(t);
    },
  };
  storage.get = async () => "tenant";
  const journal = new Journal({ storage } as any, {} as any);
  db.run("insert into events(seq,delivered,sent) values(1,1,?)", [Date.now()]);
  db.run("update progress set high=1,watermark=1");
  const replay = journal.fetch(
    new Request("https://journal/replay", {
      method: "POST",
      body: JSON.stringify({ after: 0 }),
    }),
  );
  await paused.promise;
  const alarm = journal.alarm();
  await Bun.sleep(0);
  resume.resolve();
  expect((await replay).ok).toBeTrue();
  await alarm;
  expect(times.every((t) => t <= Date.now() + 15000)).toBeTrue();
  expect(db.query("select delivered from events").values()).toEqual([[0]]);
  db.close();
});
