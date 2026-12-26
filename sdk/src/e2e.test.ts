import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Inngest,
  InngestMiddleware,
  NonRetriableError,
  serve,
} from "./index.js";

const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const VEIN_PORT = reservation.port;
const VEIN_URL = `http://127.0.0.1:${VEIN_PORT}`;

let tempDir: string;
let veinProc: ReturnType<typeof Bun.spawn>;
let appServer: ReturnType<typeof Bun.serve>;

// Shared test telemetry
const step1Executions: string[] = [];
const middlewareLog: string[] = [];
const downstreamReceived: any[] = [];
const onFailureReceived: any[] = [];
const debouncedReceived: any[] = [];
const idempotentRuns: string[] = [];
let flakyAttempts = 0;
let cancelledCompleted = false;

const traceMiddleware = new InngestMiddleware({
  name: "test-trace",
  init: () => ({
    onSendEvent: () => ({
      transformInput: ({ payloads }) => {
        middlewareLog.push(`send:${payloads.map((p) => p.name).join(",")}`);
        return { payloads };
      },
    }),
    onFunctionRun: ({ fn }) => ({
      transformInput: () => ({
        ctx: { traceTag: `traced:${fn.id()}` },
      }),
      finished: ({ result }) => {
        middlewareLog.push(`finished:${fn.id()}:${result.error ? "err" : "ok"}`);
      },
    }),
  }),
});

const vein = new Inngest({
  id: "vein-e2e",
  baseUrl: VEIN_URL,
  eventKey: "e2e-key",
  isDev: true,
  middleware: [traceMiddleware],
});

const multiStepFn = vein.createFunction(
  { id: "multi-step", name: "Multi Step Pipeline", retries: 1 },
  { event: "test/multi-step" },
  async ({ event, step, traceTag }) => {
    const a = await step.run("step-one", async () => {
      step1Executions.push(event.data.orderId);
      return { doubled: event.data.n * 2, tag: traceTag };
    });

    await step.sleep("short-nap", "120ms");

    const b = await step.run("step-two", async () => {
      return { sum: a.doubled + 10, tag: a.tag };
    });

    await step.sendEvent("emit-downstream", {
      name: "test/downstream",
      data: { sum: b.sum },
    });

    return { final: b.sum, tag: b.tag };
  }
);

const downstreamFn = vein.createFunction(
  { id: "downstream" },
  { event: "test/downstream" },
  async ({ event }) => {
    downstreamReceived.push(event.data);
    return { ack: true };
  }
);

const childFn = vein.createFunction(
  { id: "child-worker" },
  { event: "test/child-unused" },
  async ({ event, step }) => {
    const res = await step.run("compute", async () => ({
      greeting: `hello ${event.data.who}`,
    }));
    return res;
  }
);

const parentInvokeFn = vein.createFunction(
  { id: "parent-invoker" },
  { event: "test/invoke-parent" },
  async ({ event, step }) => {
    const childResult = await step.invoke("call-child", {
      function: childFn,
      data: { who: event.data.who },
    });
    return { parentSaw: childResult.greeting };
  }
);

const waitForEventFn = vein.createFunction(
  { id: "wait-for-approval" },
  { event: "test/request-approval" },
  async ({ event, step }) => {
    const approval = await step.waitForEvent("await-approval", {
      event: "test/approved",
      timeout: event.data.strictFilter || event.data.emptyMatch ? "1s" : "10s",
      ...(event.data.strictFilter ? { if: "event.data.ticket-id == async.data.ticket-id" }
        : event.data.useMatch ? { match: "data.ticket-id" } : { if: event.data.emptyFilter ? "" : "event.data.ticketId == async.data.ticketId" }),
    });
    return { approvedBy: approval?.data?.by ?? null };
  }
);

const flakyFn = vein.createFunction(
  { id: "flaky-job", retries: 2 },
  { event: "test/flaky" },
  async ({ attempt }) => {
    flakyAttempts += 1;
    if (attempt === 0) {
      throw new Error("Transient blip");
    }
    return { recoveredOnAttempt: attempt };
  }
);

const nonRetriableFn = vein.createFunction(
  {
    id: "fatal-job",
    retries: 3,
    onFailure: async ({ event, error }) => {
      onFailureReceived.push({
        fnId: event.data.function_id,
        msg: error.message,
      });
    },
  },
  { event: "test/fatal" },
  async () => {
    throw new NonRetriableError("Invalid input — do not retry");
  }
);

const cancelableFn = vein.createFunction(
  {
    id: "cancelable-job",
    cancelOn: [{ event: "test/cancel-now", match: "data.jobId" }],
  },
  { event: "test/start-cancelable" },
  async ({ step }) => {
    await step.sleep("long-wait", "30s");
    cancelledCompleted = true;
    return { done: true };
  }
);

const debouncedFn = vein.createFunction(
  {
    id: "debounced-job",
    debounce: { key: "event.data.key", period: "200ms" },
  },
  { event: "test/debounced" },
  async ({ event }) => {
    debouncedReceived.push(event.data.seq);
    return { seq: event.data.seq };
  }
);

const idempotentFn = vein.createFunction(
  {
    id: "idempotent-job",
    idempotency: "event.data.dedupKey",
  },
  { event: "test/idempotent" },
  async ({ event }) => {
    idempotentRuns.push(event.data.dedupKey);
    return { ok: true };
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
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "vein-e2e-"));
  const dbPath = join(tempDir, "vein.db");
  const binPath = join(import.meta.dir, "../../bin/vein");

  // Start the Blood Vein engine
  reservation.stop();
  veinProc = Bun.spawn([
    binPath,
    "--port",
    String(VEIN_PORT),
    "--db",
    dbPath,
    "--poll-ms",
    "15",
  ], {
    stdout: "pipe",
    stderr: "pipe",
  });

  await waitFor(async () => {
    try {
      const r = await fetch(`${VEIN_URL}/health`);
      return r.ok;
    } catch {
      return false;
    }
  });

  // Start the app HTTP server with Vein SDK `serve(...)`
  const handler = serve({
    client: vein,
    functions: [
      multiStepFn,
      downstreamFn,
      childFn,
      parentInvokeFn,
      waitForEventFn,
      flakyFn,
      nonRetriableFn,
      cancelableFn,
      debouncedFn,
      idempotentFn,
    ],
  });

  appServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/api/inngest") {
        return handler.fetch(req);
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  // Sync app with Vein Blood engine
  const syncRes = await fetch(`${VEIN_URL}/api/v1/apps/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `http://127.0.0.1:${appServer.port}/api/inngest` }),
  });
  const syncJson = (await syncRes.json()) as { synced: number };
  expect(syncJson.synced).toBe(10);
});

afterAll(() => {
  appServer?.stop(true);
  veinProc?.kill();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein Blood Engine + TypeScript SDK E2E", () => {
  test("health and built-in inspector UI work", async () => {
    const h = (await fetch(`${VEIN_URL}/health`).then((r) => r.json())) as any;
    expect(h.engine).toBe("vein");
    expect(h.language).toBe("blood");
    expect(h.functions).toBe(10);

    const ui = await fetch(`${VEIN_URL}/`).then((r) => r.text());
    expect(ui).toContain("VEIN");
    expect(ui).toContain("BLOOD ENGINE");
  });

  test("multi-step memoization, durable sleep, middleware, and step.sendEvent fan-out", async () => {
    await vein.send({
      name: "test/multi-step",
      data: { orderId: "ord-1", n: 21 },
    });

    const completedRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-multi-step" && r.status === "COMPLETED"
      );
    });

    expect(completedRun.output).toEqual({
      final: 52,
      tag: "traced:multi-step",
    });
    // Step 1 must have executed EXACTLY ONCE across all replay turns!
    expect(step1Executions).toEqual(["ord-1"]);
    // Downstream event emitted via step.sendEvent must have been delivered!
    await waitFor(() => downstreamReceived.length > 0);
    expect(downstreamReceived[0]).toEqual({ sum: 52 });
    expect(middlewareLog.some((l) => l.startsWith("send:test/multi-step"))).toBe(true);
  });

  test("step.invoke calls child function and resumes parent with typed output", async () => {
    await vein.send({
      name: "test/invoke-parent",
      data: { who: "Blood" },
    });

    const parentRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-parent-invoker" && r.status === "COMPLETED"
      );
    });

    expect(parentRun.output).toEqual({ parentSaw: "hello Blood" });
  });

  test("step.waitForEvent suspends and wakes on matching CEL event", async () => {
    await vein.send({
      name: "test/request-approval",
      data: { ticketId: "tkt-99" },
    });

    await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-wait-for-approval" && r.status === "WAITING"
      );
    });

    // Send non-matching event first — should NOT wake
    await vein.send({
      name: "test/approved",
      data: { ticketId: "tkt-other", by: "nobody" },
    });
    await Bun.sleep(100);

    // Send matching event — SHOULD wake immediately!
    await vein.send({
      name: "test/approved",
      data: { ticketId: "tkt-99", by: "alice" },
    });

    const doneRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-wait-for-approval" && r.status === "COMPLETED"
      );
    });
    expect(doneRun.output).toEqual({ approvedBy: "alice" });
  });

  test("waitForEvent.match accepts hyphenated JSON fields", async () => {
    await vein.send({ name: "test/request-approval", data: { useMatch: true, "ticket-id": "t-2" } });
    const waiting = await waitFor(async () => {
      const runs: any = await (await fetch(`${VEIN_URL}/v1/runs`)).json();
      return runs.data.find((r: any) => r.functionId === "vein-e2e-wait-for-approval" && r.status === "WAITING");
    });
    await vein.send({ name: "test/approved", data: { by: "unrelated" } });
    await vein.send({ name: "test/approved", data: { "ticket-id": "t-2", by: "bob" } });
    const done = await waitFor(async () => {
      const runs: any = await (await fetch(`${VEIN_URL}/v1/runs`)).json();
      return runs.data.find((r: any) => r.id === waiting.id && r.status === "COMPLETED");
    });
    expect(done.output).toEqual({ approvedBy: "bob" });
  });

  test.each([
    { reason: "an invalid explicit filter", options: { strictFilter: true }, ticket: "t-3" },
    { reason: "an empty shorthand identifier", options: { useMatch: true, emptyMatch: true }, ticket: "" },
  ])("waitForEvent times out on $reason", async ({ options, ticket }) => {
    await vein.send({ name: "test/request-approval", data: { ...options, "ticket-id": ticket } });
    const waiting = await waitFor(async () => {
      const runs: any = await (await fetch(`${VEIN_URL}/v1/runs`)).json();
      return runs.data.find((r: any) => r.functionId === "vein-e2e-wait-for-approval" && r.status === "WAITING");
    });
    await vein.send({ name: "test/approved", data: { "ticket-id": ticket, by: "bob" } });
    const done = await waitFor(async () => {
      const runs: any = await (await fetch(`${VEIN_URL}/v1/runs`)).json();
      return runs.data.find((r: any) => r.id === waiting.id && r.status === "COMPLETED");
    });
    expect(done.output).toEqual({ approvedBy: null });
  });

  test("explicit empty wait filters cannot become unconditional waiters", async () => {
    await vein.send({ name: "test/request-approval", data: { emptyFilter: true } });
    await waitFor(async () => {
      const runs: any = await (await fetch(`${VEIN_URL}/v1/runs`)).json();
      return runs.data.find((r: any) => r.functionId === "vein-e2e-wait-for-approval" && r.status === "FAILED");
    });
  });

  test("automatic retry recovers from transient failure", async () => {
    await vein.send({ name: "test/flaky", data: {} });

    const doneRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-flaky-job" && r.status === "COMPLETED"
      );
    });
    expect(flakyAttempts).toBe(2);
    expect(doneRun.output).toEqual({ recoveredOnAttempt: 1 });
  });

  test("NonRetriableError skips retries and marks FAILED", async () => {
    await vein.send({ name: "test/fatal", data: {} });

    const failedRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-fatal-job" && r.status === "FAILED"
      );
    });
    expect(failedRun.attempt).toBe(0);
    expect(failedRun.error.message).toContain("Invalid input");
  });

  test("cancelOn cancels active sleeping run immediately", async () => {
    await vein.send({
      name: "test/start-cancelable",
      data: { jobId: "job-777" },
    });

    await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-cancelable-job" && r.status === "SLEEPING"
      );
    });

    await vein.send({
      name: "test/cancel-now",
      data: { jobId: "job-777" },
    });

    const cancelledRun = await waitFor(async () => {
      const runs = (await fetch(`${VEIN_URL}/v1/runs`).then((r) => r.json())) as any;
      return runs.data.find(
        (r: any) => r.functionId === "vein-e2e-cancelable-job" && r.status === "CANCELLED"
      );
    });
    expect(cancelledRun.status).toBe("CANCELLED");
    expect(cancelledCompleted).toBe(false);
  });

  test("debounce coalesces rapid events into a single run with latest payload", async () => {
    await vein.send({ name: "test/debounced", data: { key: "k1", seq: 1 } });
    await Bun.sleep(40);
    await vein.send({ name: "test/debounced", data: { key: "k1", seq: 2 } });
    await Bun.sleep(40);
    await vein.send({ name: "test/debounced", data: { key: "k1", seq: 3 } });

    await waitFor(() => debouncedReceived.length === 1);
    expect(debouncedReceived).toEqual([3]);
  });

  test("idempotency deduplicates runs with the same key", async () => {
    await vein.send({ name: "test/idempotent", data: { dedupKey: "uniq-1" } });
    await vein.send({ name: "test/idempotent", data: { dedupKey: "uniq-1" } });
    await vein.send({ name: "test/idempotent", data: { dedupKey: "uniq-1" } });

    await waitFor(() => idempotentRuns.length === 1);
    await Bun.sleep(150);
    expect(idempotentRuns).toEqual(["uniq-1"]);
  });
});
