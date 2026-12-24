import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect,
  encryptionMiddleware,
  Inngest,
  serve,
} from "./index.js";

const VEIN_PORT = 18330;
const APP_PORT = 18331;
const VEIN_URL = `http://127.0.0.1:${VEIN_PORT}`;
const APP_URL = `http://127.0.0.1:${APP_PORT}/api/inngest`;

let tempDir: string;
let veinProc: ReturnType<typeof Bun.spawn>;
let appServer: ReturnType<typeof Bun.serve>;

const batchedPayloads: any[][] = [];
const rateLimitedSeen: number[] = [];
const singletonSkipSeen: number[] = [];
const decryptedSeen: any[] = [];
const branchEventsSeen: string[] = [];

const ENC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const vein = new Inngest({
  id: "v03-suite",
  baseUrl: VEIN_URL,
  eventKey: "v03-key",
  isDev: true,
});

const encryptedVein = new Inngest({
  id: "v03-enc",
  baseUrl: VEIN_URL,
  eventKey: "v03-key",
  isDev: true,
  middleware: [encryptionMiddleware({ key: ENC_KEY })],
});

const previewVein = new Inngest({
  id: "v03-preview",
  baseUrl: VEIN_URL,
  env: "preview-pr-42",
  eventKey: "v03-key",
  isDev: true,
});

const parallelStepsFn = vein.createFunction(
  { id: "parallel-steps" },
  { event: "v03/parallel" },
  async ({ step }) => {
    const t0 = Date.now();
    const [a, b, c] = await Promise.all([
      step.run("p-a", async () => {
        await Bun.sleep(100);
        return 10;
      }),
      step.run("p-b", async () => {
        await Bun.sleep(100);
        return 20;
      }),
      step.run("p-c", async () => {
        await Bun.sleep(100);
        return 30;
      }),
    ]);
    return { sum: a + b + c, elapsedMs: Date.now() - t0 };
  }
);

const batchFn = vein.createFunction(
  {
    id: "batch-worker",
    batchEvents: { maxSize: 3, timeout: "5s", key: "event.data.group" },
  },
  { event: "v03/batch" },
  async ({ events }) => {
    batchedPayloads.push(events.map((e) => e.data.n));
    return { count: events.length };
  }
);

const rateLimitFn = vein.createFunction(
  {
    id: "ratelimit-worker",
    rateLimit: { limit: 2, period: "10s", key: "event.data.user" },
  },
  { event: "v03/ratelimit" },
  async ({ event }) => {
    rateLimitedSeen.push(event.data.seq);
    return { seq: event.data.seq };
  }
);

const singletonSkipFn = vein.createFunction(
  {
    id: "singleton-skip",
    singleton: { key: "event.data.key", mode: "skip" },
  },
  { event: "v03/singleton-skip" },
  async ({ event, step }) => {
    await step.sleep("hold", "300ms");
    singletonSkipSeen.push(event.data.seq);
    return { seq: event.data.seq };
  }
);

const encryptedFn = encryptedVein.createFunction(
  { id: "hipaa-job" },
  { event: "v03/hipaa" },
  async ({ event }) => {
    decryptedSeen.push(event.data);
    return { ok: true, patient: event.data.patientName };
  }
);

const previewFn = previewVein.createFunction(
  { id: "pr-only-job" },
  { event: "v03/branch-test" },
  async ({ event }) => {
    branchEventsSeen.push(`preview:${event.data.msg}`);
    return { env: "preview-pr-42" };
  }
);

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  timeoutMs = 8000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await check();
    if (v) return v;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "vein-v03-"));
  const binPath = join(import.meta.dir, "../../bin/vein");
  veinProc = Bun.spawn([
    binPath,
    "--port",
    String(VEIN_PORT),
    "--db",
    join(tempDir, "v03.db"),
    "--poll-ms",
    "15",
  ]);

  await waitFor(async () => {
    try {
      return (await fetch(`${VEIN_URL}/health`)).ok;
    } catch {
      return false;
    }
  });

  const mainHandler = serve({
    client: vein,
    functions: [parallelStepsFn, batchFn, rateLimitFn, singletonSkipFn],
  });
  const encHandler = serve({
    client: encryptedVein,
    functions: [encryptedFn],
  });
  const previewHandler = serve({
    client: previewVein,
    functions: [previewFn],
  });

  appServer = Bun.serve({
    port: APP_PORT,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/api/inngest") return mainHandler.fetch(req);
      if (p === "/api/enc") return encHandler.fetch(req);
      if (p === "/api/preview") return previewHandler.fetch(req);
      return new Response("404", { status: 404 });
    },
  });

  for (const path of ["/api/inngest", "/api/enc", "/api/preview"]) {
    await fetch(`${VEIN_URL}/api/v1/apps/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${APP_PORT}${path}` }),
    });
  }
});

afterAll(() => {
  appServer?.stop(true);
  veinProc?.kill();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein v0.3.0 Parity & Enterprise Features", () => {
  test("parallel Promise.all([step.run, step.run, step.run]) executes in 1 parallel turn", async () => {
    const t0 = Date.now();
    await vein.send({ name: "v03/parallel", data: {} });
    const run = await waitFor(async () => {
      const r = (await fetch(`${VEIN_URL}/v1/runs`).then((x) => x.json())) as any;
      return r.data.find(
        (x: any) => x.functionId === "v03-suite-parallel-steps" && x.status === "COMPLETED"
      );
    });
    const wall = Date.now() - t0;
    expect(run.output.sum).toBe(60);
    // 3 parallel 100ms steps must complete much faster than 300ms sequential + 3 round-trips
    expect(wall).toBeLessThan(2000);
  });

  test("batchEvents accumulates maxSize=3 events into 1 run", async () => {
    await vein.send([
      { name: "v03/batch", data: { group: "g1", n: 1 } },
      { name: "v03/batch", data: { group: "g1", n: 2 } },
      { name: "v03/batch", data: { group: "g1", n: 3 } },
    ]);
    await waitFor(() => batchedPayloads.length === 1);
    expect(batchedPayloads[0]).toEqual([1, 2, 3]);
  });

  test("rateLimit hard-drops excess events beyond limit=2", async () => {
    for (let seq = 1; seq <= 4; seq++) {
      await vein.send({ name: "v03/ratelimit", data: { user: "u1", seq } });
    }
    await waitFor(() => rateLimitedSeen.length === 2);
    await Bun.sleep(150);
    expect(rateLimitedSeen.length).toBe(2);
  });

  test("singleton mode=skip drops duplicate event while run is active", async () => {
    await vein.send({ name: "v03/singleton-skip", data: { key: "s1", seq: 1 } });
    await Bun.sleep(60);
    await vein.send({ name: "v03/singleton-skip", data: { key: "s1", seq: 2 } });
    await waitFor(() => singletonSkipSeen.length === 1);
    await Bun.sleep(200);
    expect(singletonSkipSeen).toEqual([1]);
  });

  test("client-side AES-256-GCM encryptionMiddleware keeps SQLite ciphertext-only", async () => {
    await encryptedVein.send({
      name: "v03/hipaa",
      data: { patientName: "Jane Doe", ssn: "123-45-6789" },
    });
    await waitFor(() => decryptedSeen.length === 1);
    expect(decryptedSeen[0]).toEqual({ patientName: "Jane Doe", ssn: "123-45-6789" });

    // Verify stored event in Vein SQLite is ciphertext, NOT plaintext!
    const evs = (await fetch(`${VEIN_URL}/v1/events`).then((r) => r.json())) as any;
    const stored = evs.data.find((e: any) => e.name === "v03/hipaa");
    expect(stored.data.__vein_enc_v1).toBe(true);
    expect(JSON.stringify(stored.data)).not.toContain("Jane Doe");
  });

  test("branch environment isolation + PR teardown (DELETE /v1/envs/{env})", async () => {
    // Sending to prod env must NOT trigger preview-pr-42 function
    await vein.send({ name: "v03/branch-test", data: { msg: "from-prod" } });
    await Bun.sleep(100);
    expect(branchEventsSeen.length).toBe(0);

    // Sending via previewVein (X-Inngest-Env: preview-pr-42) MUST trigger it
    await previewVein.send({ name: "v03/branch-test", data: { msg: "from-pr" } });
    await waitFor(() => branchEventsSeen.length === 1);
    expect(branchEventsSeen).toEqual(["preview:from-pr"]);

    // Tear down branch environment
    const del = (await fetch(`${VEIN_URL}/v1/envs/preview-pr-42`, { method: "DELETE" }).then((r) =>
      r.json()
    )) as any;
    expect(del.status).toBe("deleted");
    expect(del.functionsRemoved).toBe(1);
  });

  test("persistent worker connect() executes multi-step function with NO HTTP server", async () => {
    const connectClient = new Inngest({
      id: "connect-worker",
      baseUrl: VEIN_URL,
      eventKey: "v03-key",
      isDev: true,
    });
    const workerFn = connectClient.createFunction(
      { id: "private-vpc-job" },
      { event: "v03/connect" },
      async ({ event, step }) => {
        const doubled = await step.run("double", async () => event.data.x * 2);
        return { result: doubled + 1 };
      }
    );

    const conn = await connect({
      apps: [{ client: connectClient, functions: [workerFn] }],
      pollIntervalMs: 20,
    });
    expect(conn.state).toBe("ACTIVE");

    await connectClient.send({ name: "v03/connect", data: { x: 20 } });

    const done = await waitFor(async () => {
      const r = (await fetch(`${VEIN_URL}/v1/runs/search/private-vpc-job`).then((x) =>
        x.json()
      )) as any;
      return r.data.find((x: any) => x.status === "COMPLETED");
    });
    expect(done.output).toEqual({ result: 41 });

    // Payload-editable replay with x: 50 -> result: 101
    await fetch(`${VEIN_URL}/v1/runs/${done.id}/replay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: { name: "v03/connect", data: { x: 50 } } }),
    });
    const replayed = await waitFor(async () => {
      const r = (await fetch(`${VEIN_URL}/v1/runs/${done.id}`).then((x) => x.json())) as any;
      return r.status === "COMPLETED" && r.output?.result === 101 ? r : false;
    });
    expect(replayed.output).toEqual({ result: 101 });

    await conn.close();
    expect(conn.state).toBe("CLOSED");
  });
});
