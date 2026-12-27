import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServeHandler, Inngest, StepError } from "./index.js";
import { validStepMap } from "./step.js";

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined>,
  timeoutMs = 5000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await check();
    if (v) return v;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("SDK honest event acknowledgements (unit)", () => {
  const makeClient = (responseFactory: () => Response) =>
    new Inngest({
      id: "honest-unit",
      baseUrl: "http://127.0.0.1:1",
      eventKey: "test-key",
      isDev: true,
      fetch: (async () => responseFactory()) as typeof globalThis.fetch,
    });

  test("throws when server returns 200 with empty ids for a non-empty event", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: [], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    await expect(client.send({ name: "demo/event", data: {} })).rejects.toThrow(
      /acknowledged 0 of 1/i
    );
  });

  test("throws when server returns 200 with fewer ids than submitted batch", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: ["only-one"], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    await expect(
      client.send([
        { name: "demo/a", data: {} },
        { name: "demo/b", data: {} },
      ])
    ).rejects.toThrow(/acknowledged 1 of 2/i);
  });

  test("throws when server returns 200 with missing ids field", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    await expect(client.send({ name: "demo/event", data: {} })).rejects.toThrow(
      /missing ids array/i
    );
  });

  test("throws when server returns 200 with blank event id", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: [""], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    await expect(client.send({ name: "demo/event", data: {} })).rejects.toThrow(
      /empty or non-string event ID/i
    );
  });

  test("throws when server returns 503 Service Unavailable", async () => {
    const client = makeClient(
      () =>
        new Response(
          JSON.stringify({
            error: "Storage unavailable: database is locked",
            status: 503,
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }
        )
    );
    await expect(client.send({ name: "demo/event", data: {} })).rejects.toThrow(
      /503/
    );
  });

  test("throws when server returns mismatched explicit event IDs of matching length", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: ["a", "a"], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    await expect(
      client.send([
        { id: "a", name: "demo/a", data: {} },
        { id: "b", name: "demo/b", data: {} },
      ])
    ).rejects.toThrow(/mismatched event ID/i);
  });

  test("accepts server-generated unique event IDs when caller passes explicit id", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: ["held-1234"], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    const res = await client.send({ id: "payment:42", name: "demo/pay", data: {} });
    expect(res.ids).toEqual(["held-1234"]);
  });

  test("StepError preserves built-in error names and normalizes custom names to Error", () => {
    const typed = new StepError("step-1", { name: "TypeError", message: "bad type" });
    expect(typed.name).toBe("TypeError");
    expect(typed.message).toBe("bad type");

    const custom = new StepError("step-2", { name: "NonRetriableError", message: "stop" });
    expect(custom.name).toBe("Error");
    expect(custom.message).toBe("stop");

    const unnamed = new StepError("step-3", { message: "generic boom" });
    expect(unnamed.name).toBe("Error");
    expect(unnamed.message).toBe("generic boom");
  });

  test("validStepMap accepts Inngest v1 tagged data/error envelopes", () => {
    expect(
      validStepMap({
        a: { type: "data", data: { ok: true } },
        b: { type: "error", error: { name: "Error", message: "boom" } },
        c: { data: 123 },
      })
    ).toBe(true);
    expect(validStepMap({ a: { type: "data", error: { message: "wrong" } } })).toBe(false);
    expect(validStepMap({ a: { type: "data", data: 1, extra: true } })).toBe(false);
  });

  test("step.sendEvent returns StepError opcode instead of hanging when /e returns 503", async () => {
    const client = makeClient(
      () =>
        new Response(
          JSON.stringify({ error: "Storage unavailable: database is locked", status: 503 }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        )
    );
    const fn = client.createFunction(
      { id: "send-step-fn" },
      { event: "demo/trigger" },
      async ({ step }) => {
        await step.sendEvent("emit-next", { name: "demo/next", data: {} });
        return { ok: true };
      }
    );
    const handler = createServeHandler({ client, functions: [fn] });
    const req = new Request("http://local/?fnId=send-step-fn&stepId=step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: { id: "ev-1", name: "demo/trigger", data: {} },
        events: [{ id: "ev-1", name: "demo/trigger", data: {} }],
        steps: {},
        ctx: { fn_id: "send-step-fn", run_id: "run-1", attempt: 0, max_attempts: 4 },
      }),
    });
    const resp = await Promise.race([
      handler.POST(req),
      Bun.sleep(2000).then(() => {
        throw new Error("step.sendEvent hung on 503");
      }),
    ]);
    expect(resp.status).toBe(206);
    const ops = (await resp.json()) as Array<{ op: string; id: string; error?: { message: string } }>;
    expect(ops.length).toBe(1);
    expect(ops[0].op).toBe("StepError");
    expect(ops[0].id).toBe("emit-next");
    expect(ops[0].error?.message).toMatch(/503/);
  });

  test("allows empty batch returning empty ids", async () => {
    const client = makeClient(
      () =>
        new Response(JSON.stringify({ ids: [], status: 200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    const res = await client.send([]);
    expect(res.ids).toEqual([]);
  });
});

describe("Vein Engine honest storage & write-lock contention (E2E)", () => {
  let tempDir: string;
  let dbPath: string;
  let port: number;
  let baseUrl: string;
  let veinProc: ReturnType<typeof Bun.spawn>;
  let client: Inngest;
  const eventKey = "honest-lock-key";

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vein-honest-"));
    dbPath = join(tempDir, "vein.db");
    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const binPath = join(import.meta.dir, "../../bin/vein");

    veinProc = Bun.spawn(
      [
        binPath,
        "--port",
        String(port),
        "--db",
        dbPath,
        "--sync-mode",
        "full",
        "--event-key",
        eventKey,
      ],
      { stdout: "pipe", stderr: "pipe" }
    );

    await waitFor(async () => {
      try {
        const r = await fetch(`${baseUrl}/readyz`);
        return r.status === 200;
      } catch {
        return false;
      }
    });

    client = new Inngest({
      id: "honest-e2e",
      baseUrl,
      eventKey,
      isDev: true,
    });
  });

  afterAll(() => {
    try {
      veinProc?.kill();
    } catch {}
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("rejects malformed mixed batch atomically with 400 and persists zero rows", async () => {
    const res = await fetch(`${baseUrl}/e/${eventKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { id: "mixed-1", name: "demo", data: { n: 1 } },
        { data: {} },
      ]),
    });
    expect(res.status).toBe(400);

    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db
        .query("SELECT id FROM events WHERE id = 'mixed-1'")
        .all();
      expect(rows.length).toBe(0);
    } finally {
      db.close();
    }
  });

  test("returns 503 on /e, /readyz, /healthz when SQLite is write-locked and recovers cleanly after release", async () => {
    // Seed an event first so WAL is active
    const seed = await client.send({
      id: "lock-seed",
      name: "demo/seed",
      data: { ok: true },
    });
    expect(seed.ids).toEqual(["lock-seed"]);

    // Hold an external SQLite write lock
    const locker = new Database(dbPath);
    locker.exec("BEGIN IMMEDIATE");
    try {
      // Health / readiness probes must report 503 (never static 200)
      const [hRes, hzRes, rzRes] = await Promise.all([
        fetch(`${baseUrl}/health`),
        fetch(`${baseUrl}/healthz`),
        fetch(`${baseUrl}/readyz`),
      ]);
      expect(hRes.status).toBe(503);
      expect(hzRes.status).toBe(503);
      expect(rzRes.status).toBe(503);

      // Raw POST /e must return 503, NEVER 200 {"ids":[]}
      const rawRes = await fetch(`${baseUrl}/e/${eventKey}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([{ id: "during-lock", name: "demo", data: {} }]),
      });
      expect(rawRes.status).toBe(503);

      // SDK send must throw
      await expect(
        client.send({ id: "sdk-during-lock", name: "demo", data: {} })
      ).rejects.toThrow(/503/);
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }

    // Engine must immediately recover with zero wedged transactions
    const rzAfter = await fetch(`${baseUrl}/readyz`);
    expect(rzAfter.status).toBe(200);

    const after = await client.send({
      id: "after-lock",
      name: "demo/after",
      data: { ok: true },
    });
    expect(after.ids).toEqual(["after-lock"]);

    const db = new Database(dbPath, { readonly: true });
    try {
      const ids = db
        .query("SELECT id FROM events ORDER BY id")
        .all()
        .map((r: any) => r.id);
      expect(ids).toContain("lock-seed");
      expect(ids).toContain("after-lock");
      expect(ids).not.toContain("during-lock");
      expect(ids).not.toContain("sdk-during-lock");
    } finally {
      db.close();
    }
  }, 15000);

  test("normalizes ASCII and Unicode whitespace-only event ids cleanly without SDK mismatch", async () => {
    const res = await client.send([
      { id: "   ", name: "demo/ws", data: { ok: true } },
      { id: "\u00a0\u2003", name: "demo/uws", data: { ok: true } },
      { name: "demo/auto", data: { ok: true } },
    ]);
    expect(res.ids.length).toBe(3);
    for (const id of res.ids) {
      expect(id.trim().length).toBeGreaterThan(0);
    }
  });

  test("event deduplication is scoped per environment so identical IDs in different envs are both stored", async () => {
    const r1 = await fetch(`${baseUrl}/e/${eventKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Inngest-Env": "env-a" },
      body: JSON.stringify([{ id: "shared-id-1", name: "demo/env", data: {} }]),
    });
    const r2 = await fetch(`${baseUrl}/e/${eventKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Inngest-Env": "env-b" },
      body: JSON.stringify([{ id: "shared-id-1", name: "demo/env", data: {} }]),
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const db = new Database(dbPath);
    try {
      const envs = db
        .query("SELECT env FROM events WHERE id = 'shared-id-1' ORDER BY env")
        .all()
        .map((r: any) => r.env);
      expect(envs).toEqual(["env-a", "env-b"]);
    } finally {
      db.close();
    }
  });

  test("healthz returns 503 quickly (<1s) even while 100 sends contend on a write lock", async () => {
    const locker = new Database(dbPath);
    locker.exec("BEGIN IMMEDIATE");
    try {
      const sends = Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          fetch(`${baseUrl}/e/${eventKey}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([{ id: `contend-${i}`, name: "demo/c", data: {} }]),
          })
        )
      );
      await Bun.sleep(50);
      const t0 = Date.now();
      const hz = await fetch(`${baseUrl}/healthz`);
      const elapsed = Date.now() - t0;
      expect(hz.status).toBe(503);
      expect(elapsed).toBeLessThan(1000);

      const sendResponses = await sends;
      for (const r of sendResponses) {
        expect(r.status).toBe(503);
      }
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
  }, 15000);

  test("POST /api/v1/apps/sync returns 503 under write lock and 200 after release", async () => {
    const syncPort = await getFreePort();
    const syncSrv = Bun.serve({
      port: syncPort,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({
          appName: "sync-test-app",
          url: `http://127.0.0.1:${syncPort}/api/inngest`,
          functions: [{ id: "sync-fn", triggers: [{ event: "sync/ev" }] }],
        }),
    });
    const locker = new Database(dbPath);
    try {
      locker.exec("BEGIN IMMEDIATE");
      const lockedRes = await fetch(`${baseUrl}/api/v1/apps/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: `http://127.0.0.1:${syncPort}/api/inngest` }),
      });
      expect(lockedRes.status).toBe(503);
      locker.exec("ROLLBACK");

      const okRes = await fetch(`${baseUrl}/api/v1/apps/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: `http://127.0.0.1:${syncPort}/api/inngest` }),
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as { synced: number };
      expect(body.synced).toBe(1);
    } finally {
      try {
        locker.exec("ROLLBACK");
      } catch {}
      locker.close();
      syncSrv.stop(true);
    }
  }, 15000);

  test("execute_batch and connect() retry acks across prolonged write lock without losing run results", async () => {
    const appPort = await getFreePort();
    let httpCalls = 0;
    let locker: Database | undefined;
    const appSrv = Bun.serve({
      port: appPort,
      hostname: "127.0.0.1",
      fetch: async () => {
        httpCalls++;
        if (httpCalls === 1) {
          locker = new Database(dbPath);
          locker.exec("BEGIN IMMEDIATE");
          setTimeout(() => {
            try {
              locker?.exec("ROLLBACK");
              locker?.close();
              locker = undefined;
            } catch {}
          }, 2500);
        }
        return Response.json({ charged: true });
      },
    });

    try {
      const regRes = await fetch(`${baseUrl}/fn/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appName: "lock-survive-app",
          url: `http://127.0.0.1:${appPort}/api/inngest`,
          functions: [{ id: "lock-survive-fn", triggers: [{ event: "demo/charge" }] }],
        }),
      });
      expect(regRes.status).toBe(200);

      await client.send({ id: "charge-1", name: "demo/charge", data: {} });

      await waitFor(async () => {
        const r = (await fetch(`${baseUrl}/v1/runs`).then((x) => x.json())) as any;
        return r.data?.find(
          (run: any) => run.functionId === "lock-survive-fn" && run.status === "COMPLETED"
        );
      }, 10000);
      expect(httpCalls).toBe(1);

      // Now test connect() worker ack retry under a 2s write lock
      let connectCalls = 0;
      const connectClient = new Inngest({
        id: "connect-lock-app",
        baseUrl,
        eventKey,
        isDev: true,
      });
      const connectFn = connectClient.createFunction(
        { id: "connect-lock-fn" },
        { event: "demo/connect-lock" },
        async ({ step }) => {
          const s1 = await step.run("step-a", async () => {
            connectCalls++;
            if (connectCalls === 1) {
              locker = new Database(dbPath);
              locker.exec("BEGIN IMMEDIATE");
              setTimeout(() => {
                try {
                  locker?.exec("ROLLBACK");
                  locker?.close();
                  locker = undefined;
                } catch {}
              }, 1500);
            }
            return "a-done";
          });
          const s2 = await step.run("step-b", async () => `${s1}+b-done`);
          return { delivered: s2 };
        }
      );
      const conn = await connect({
        apps: [{ client: connectClient, functions: [connectFn] }],
        baseUrl,
        pollIntervalMs: 25,
      });
      try {
        await connectClient.send({ id: "connect-ev-1", name: "demo/connect-lock", data: {} });
        await waitFor(async () => {
          const r = (await fetch(`${baseUrl}/v1/runs`).then((x) => x.json())) as any;
          return r.data?.find(
            (run: any) =>
              run.functionId === connectFn.id(connectClient.id) &&
              run.status === "COMPLETED"
          );
        }, 10000);
        expect(connectCalls).toBe(1);
      } finally {
        await conn.close();
      }
    } finally {
      try {
        locker?.exec("ROLLBACK");
        locker?.close();
      } catch {}
      appSrv.stop(true);
    }
  }, 20000);

  test("manual replay emits fresh step.sendEvent downstream events without 24h dedup collision", async () => {
    const replayPort = await getFreePort();
    const seenChildPayloads: string[] = [];
    const replayClient = new Inngest({
      id: "replay-emit-app",
      baseUrl,
      eventKey,
      isDev: true,
    });
    const parentFn = replayClient.createFunction(
      { id: "replay-parent" },
      { event: "replay/parent" },
      async ({ event, step }) => {
        await step.sendEvent("emit-child", {
          name: "replay/child",
          data: { val: event.data.val },
        });
        return { sent: event.data.val };
      }
    );
    const childFn = replayClient.createFunction(
      { id: "replay-child" },
      { event: "replay/child" },
      async ({ event }) => {
        seenChildPayloads.push(event.data.val);
        return { seen: event.data.val };
      }
    );
    const handler = createServeHandler({
      client: replayClient,
      functions: [parentFn, childFn],
    });
    const srv = Bun.serve({
      port: replayPort,
      hostname: "127.0.0.1",
      fetch: (req) => handler.fetch(req),
    });
    try {
      const regRes = await fetch(`${baseUrl}/fn/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appName: replayClient.id,
          url: `http://127.0.0.1:${replayPort}/api/inngest`,
          functions: [
            parentFn.getConfig(replayClient.id, `http://127.0.0.1:${replayPort}/api/inngest`),
            childFn.getConfig(replayClient.id, `http://127.0.0.1:${replayPort}/api/inngest`),
          ],
        }),
      });
      expect(regRes.status).toBe(200);

      await replayClient.send({ id: "rp-orig-1", name: "replay/parent", data: { val: "v1" } });
      await waitFor(async () => seenChildPayloads.includes("v1"), 5000);

      const runsRes = (await fetch(`${baseUrl}/v1/runs`).then((r) => r.json())) as any;
      const parentRun = runsRes.data.find(
        (r: any) => r.functionId === parentFn.id(replayClient.id)
      );
      expect(parentRun).toBeDefined();

      const replayRes = await fetch(`${baseUrl}/v1/runs/${parentRun.id}/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: { id: "rp-orig-1", name: "replay/parent", data: { val: "v2-edited" } },
        }),
      });
      expect(replayRes.status).toBe(200);

      await waitFor(async () => seenChildPayloads.includes("v2-edited"), 5000);
      expect(seenChildPayloads).toEqual(["v1", "v2-edited"]);
    } finally {
      srv.stop(true);
    }
  }, 15000);
});

const litestreamBin = process.env.LITESTREAM_BIN || Bun.which("litestream");

describe.skipIf(!litestreamBin)(
  "Vein Engine + Litestream concurrent replication regression (E2E)",
  () => {
    test(
      "zero silent drops and 100% replica durability under concurrent writers + workflow execution + Litestream",
      async () => {
        const tempDir = mkdtempSync(join(tmpdir(), "vein-litestream-"));
        const dbPath = join(tempDir, "live.db");
        const cfgPath = join(tempDir, "litestream.yml");
        const logPath = join(tempDir, "litestream.log");
        const port = await getFreePort();
        const appPort = await getFreePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const binPath = join(import.meta.dir, "../../bin/vein");

        const appSrv = Bun.serve({
          port: appPort,
          hostname: "127.0.0.1",
          fetch: () => Response.json({ ok: true }),
        });

        const veinProc = Bun.spawn(
          [
            binPath,
            "--port",
            String(port),
            "--db",
            dbPath,
            "--sync-mode",
            "full",
            "--litestream",
          ],
          { stdout: "pipe", stderr: "pipe" }
        );

        let lsProc: ReturnType<typeof Bun.spawn> | undefined;
        try {
          await waitFor(async () => {
            try {
              return (await fetch(`${baseUrl}/readyz`)).status === 200;
            } catch {
              return false;
            }
          });

          // Register a workflow so background workers actively claim & commit runs alongside ingestion
          const regRes = await fetch(`${baseUrl}/fn/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              appName: "ls-app",
              url: `http://127.0.0.1:${appPort}/x`,
              env: "prod",
              functions: [{ id: "ls-wf", triggers: [{ event: "ls/go" }] }],
            }),
          });
          expect(regRes.status).toBe(200);

          // Seed initial event so WAL exists before starting Litestream
          const seedRes = await fetch(`${baseUrl}/e/k`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([{ id: "seed-0", name: "ls/seed", data: {} }]),
          });
          expect(seedRes.status).toBe(200);

          writeFileSync(
            cfgPath,
            [
              "dbs:",
              `  - path: ${dbPath}`,
              "    max-checkpoint-page-count: 0",
              "    replicas:",
              `      - name: primary`,
              `        url: "file://${join(tempDir, "primary")}"`,
              `        sync-interval: 1s`,
              `      - name: secondary`,
              `        url: "file://${join(tempDir, "secondary")}"`,
              `        sync-interval: 1s`,
              "",
            ].join("\n")
          );

          lsProc = Bun.spawn(
            [litestreamBin!, "replicate", "-config", cfgPath],
            {
              cwd: tempDir,
              stdout: Bun.file(logPath),
              stderr: Bun.file(logPath),
            }
          );

          await waitFor(async () => {
            try {
              const txt = readFileSync(logPath, "utf8");
              return txt.split("wal segment written").length - 1 >= 2;
            } catch {
              return false;
            }
          }, 10000);

          // 2 concurrent writers submitting 1.5KB events + batches for 6 seconds
          const pad = "x".repeat(1500);
          const ackIds = new Set<string>(["seed-0"]);
          let silentDrops = 0;
          let transient503 = 0;
          let unexpectedStatus = 0;
          const deadline = Date.now() + 6000;

          await Promise.all(
            [0, 1].map(async (workerIdx) => {
              let seq = 0;
              while (Date.now() < deadline) {
                const batchSize = workerIdx === 0 ? 1 : 4;
                const batch = Array.from({ length: batchSize }, (_, j) => ({
                  id: `w${workerIdx}-${seq}-${j}`,
                  name: "ls/go",
                  data: { pad },
                }));
                seq++;
                const r = await fetch(`${baseUrl}/e/k`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(batch),
                });
                const body = (await r.json()) as { ids?: string[] };
                if (r.status === 200) {
                  const ids = body.ids ?? [];
                  const exactMatch =
                    ids.length === batch.length &&
                    ids.every((id, idx) => id === batch[idx].id);
                  if (!exactMatch) {
                    silentDrops++;
                  } else {
                    for (const id of ids) ackIds.add(id);
                  }
                } else if (r.status === 503) {
                  transient503++;
                } else {
                  unexpectedStatus++;
                }
                await Bun.sleep(5);
              }
            })
          );

          // Wait for Litestream sync-interval (1s) to flush final WAL frames
          await Bun.sleep(2500);

          const readyz = await fetch(`${baseUrl}/readyz`);
          expect(readyz.status).toBe(200);
          expect(silentDrops).toBe(0);
          expect(unexpectedStatus).toBe(0);
          expect(transient503).toBeLessThanOrEqual(5);
          expect(ackIds.size).toBeGreaterThan(100);

          lsProc.kill(9);
          await lsProc.exited;
          veinProc.kill(9);
          await veinProc.exited;

          // Verify zero fatal Litestream replication errors (transient retryable PASSIVE checkpoint busy
          // ticks under heavy I/O are benign as long as 100% of rows restore cleanly with ok integrity)
          const logTxt = readFileSync(logPath, "utf8");
          const fatalReplErrors = logTxt
            .split("\n")
            .filter(
              (l) =>
                l.includes("level=ERROR") &&
                !l.includes("checkpoint: mode=PASSIVE err=database is locked")
            );
          expect(fatalReplErrors).toEqual([]);

          // Verify live DB and both restored replicas contain 100% of acknowledged events
          for (const target of ["live", "primary", "secondary"] as const) {
            const targetPath =
              target === "live" ? dbPath : join(tempDir, `${target}.db`);
            if (target !== "live") {
              const restore = Bun.spawnSync(
                [
                  litestreamBin!,
                  "restore",
                  "-config",
                  cfgPath,
                  "-replica",
                  target,
                  "-o",
                  targetPath,
                  dbPath,
                ],
                { cwd: tempDir }
              );
              expect(restore.exitCode).toBe(0);
            }
            const db = new Database(targetPath);
            try {
              const integrity = db
                .query("PRAGMA integrity_check")
                .get() as Record<string, string>;
              expect(Object.values(integrity)[0]).toBe("ok");
              const stored = new Set(
                db
                  .query("SELECT id FROM events")
                  .all()
                  .map((r: any) => r.id as string)
              );
              for (const id of ackIds) {
                expect(stored.has(id)).toBe(true);
              }
            } finally {
              db.close();
            }
          }
        } finally {
          try {
            lsProc?.kill(9);
          } catch {}
          try {
            veinProc.kill(9);
          } catch {}
          try {
            appSrv.stop(true);
          } catch {}
          try {
            rmSync(tempDir, { recursive: true, force: true });
          } catch {}
        }
      },
      30000
    );
  }
);
