import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetch as durableFetch,
  Inngest,
  InngestMiddleware,
  NonRetriableError,
  RetryAfterError,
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
  async ({ event, step, traceTag, logger }) => {
    const health = await durableFetch(VEIN_URL + "/v1/runs");
    if (!health.ok) throw new Error("Durable fetch failed");
    const [data, error] = await Promise.all([
      step.run("data-object", async () => { await Bun.sleep(45); return { data: 123 }; }),
      step.run("error-object", () => ({ error: "none" })),
    ]);
    if (data.data !== 123 || error.error !== "none") throw new Error("step envelope lost");
    const a = await step.run("step-one", async () => {
      logger.info("Started café", { authorization: "Bearer sensitive-value", count: 2 });
      logger.warn("Finished task");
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
    if (event.data.slow) await step.sleep("delay", "2s");
    const res = await step.run("compute", async () => ({
      greeting: `hello ${event.data.who}`,
      user: event.user, version: event.v,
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
      user: { id: "operator" }, v: "v2",
    });
    return { parentSaw: childResult.greeting, user: childResult.user, version: childResult.version };
  }
);

const invokeTimeoutFn = vein.createFunction(
  { id: "invoke-timeout", retries: 0 }, { event: "test/invoke-timeout" },
  async ({ step }) => {
    try {
      await step.invoke("slow-child", { function: childFn, data: { slow: true }, timeout: "0.1s" });
      return "unexpected success";
    } catch (error: any) {
      return [error.name, error.cause?.name, error.stepId];
    }
  }
);

const waitForEventFn = vein.createFunction(
  { id: "wait-for-approval" },
  { event: "test/request-approval" },
  async ({ event, step }) => {
    const approval = await step.waitForEvent("await-approval", {
      event: "test/approved",
      timeout: event.data.strictFilter || event.data.emptyMatch ? "1s" : new Date(Date.now() + 10000),
      ...(event.data.strictFilter ? { if: "event.data.ticket-id == async.data.ticket-id" }
        : event.data.useMatch ? { match: "data.ticket-id" } : { if: event.data.emptyFilter ? "" : "event.data.ticketId == async.data.ticketId" }),
    });
    return { approvedBy: approval?.data?.by ?? null };
  }
);

const startedWrites: string[] = [];
const retryWritesFn = vein.createFunction(
  { id: "retry-writes", retries: 1 },
  { event: "test/retry-writes" },
  async ({ attempt, step }) => {
    let written!: () => void;
    const signal = new Promise<void>(resolve => { written = resolve; });
    const [a, b] = await Promise.all([
      step.run("write", () => { startedWrites.push("write"); written(); return 1; }),
      step.run("slow", async () => { await Bun.sleep(25); startedWrites.push("slow"); return 2; }),
      attempt === 0 ? signal.then(() => { throw new Error("transient"); }) : undefined,
    ]);
    return { sum: a + b, attempt };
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
        name: error.name,
        hasStack: Boolean(error.stack?.includes(error.message)),
        msg: error.message,
      });
    },
  },
  { event: "test/fatal" },
  async ({ event, step }) => {
    if (event.data.insideStep) {
      return Promise.all([
        step.run("fatal", () => { throw new NonRetriableError("Step failed"); }),
        step.run("transient", () => { throw new Error("Network failed"); }),
      ]);
    }
    await Bun.sleep(45);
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

let repaired = false;
let commits = 0;
let executions = 0;
let otherExecutions = 0;
const replayFailed = vein.createFunction(
  { id: "repair", retries: 1 }, { event: "test/repair" },
  async ({ step }) => Promise.all([
    step.run("saved", () => ++commits),
    step.run("other", () => {
      otherExecutions++;
      if (!repaired) throw new RetryAfterError("also unavailable", "1s");
      return "online";
    }),
    step.run("fault", () => {
      executions++;
      if (!repaired) throw new RetryAfterError("outage", "1s");
      return "fixed";
    }),
  ]),
);

const registeredFunctions = [
  replayFailed,
  multiStepFn,
  downstreamFn,
  childFn,
  parentInvokeFn,
  invokeTimeoutFn,
  waitForEventFn,
  flakyFn,
  retryWritesFn,
  nonRetriableFn,
  cancelableFn,
  debouncedFn,
  idempotentFn,
];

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
    streaming: "force",
    client: vein,
    functions: registeredFunctions,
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
  expect(syncJson.synced).toBe(registeredFunctions.length);
});

afterAll(() => {
  appServer?.stop(true);
  veinProc?.kill();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein Blood Engine + TypeScript SDK E2E", () => {
  test("embedded inspector serves offline assets and manages a run through the admin API", async () => {
    const response = await fetch(VEIN_URL + "/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("Step waterfall");
    expect(html).toContain("AES-GCM");
    expect(html).not.toMatch(/<(script|link)\b[^>]*(src|href)=/i);
    const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();

    async function api(path: string, body?: object): Promise<any> {
      const res = await fetch(VEIN_URL + "/v1/" + path, body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res.json();
    }
    const functionId = "vein-e2e-child-worker";
    const registration = async () => (await api("functions")).data.find((f: any) => f.id === functionId);
    const { env, paused } = await registration();
    expect(paused).toBe(false);
    const scope = { env, functionId };
    await api("functions/pause", scope);
    try {
      await vein.send({ name: "test/child-unused", data: { who: "inspector-probe" } });
      expect(await registration()).toMatchObject({ paused: true, queued: 1, running: 0 });
      const page = await api("runs?compact=true&query=inspector-probe&status=QUEUED&env=" + encodeURIComponent(env));
      expect(page.data).toHaveLength(1);
      const { id } = page.data[0];
      const run = "runs/" + id;
      await api(run + "/cancel", {});
      expect((await api(run)).status).toBe("CANCELLED");
      await api(run + "/replay", {});
      expect((await api(run)).status).toBe("QUEUED");
      await api("functions/unpause", scope);
      const completed = await waitFor(async () => {
        const detail = await api(run);
        return detail.status === "COMPLETED" && detail;
      });
      expect(completed.output.greeting).toBe("hello inspector-probe");
      expect(completed.stepTelemetry.length).toBeGreaterThan(0);
      const [stepId] = Object.keys(completed.steps);
      await api("functions/pause", scope);
      await api(run + "/rewind", { env, stepId });
      expect(await api(run)).toMatchObject({ status: "QUEUED", steps: {} });
      expect((await api("runs?query=" + id)).data[0].id).toBe(id);
      await api(run + "/cancel", {});
    } finally {
      await api("functions/unpause", scope);
    }
    expect(await registration()).toMatchObject({ paused: false, queued: 0 });
  });

  test("bulk replay retries exhausted parallel steps and preserves their successful sibling", async () => {
    await vein.send({ name: "test/repair", data: {} });
    const read = async (status: string) => {
      const runs = await fetch(`${VEIN_URL}/v1/runs`).then(r => r.json());
      return runs.data.find((r: any) => r.functionId === "vein-e2e-repair" && r.status === status);
    };
    const failed = await waitFor(() => read("FAILED"));
    expect(failed.attempt).toBe(1);
    expect(executions).toBe(2);
    repaired = true;
    const response = await fetch(`${VEIN_URL}/v1/runs/replay-failed`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ functionId: "vein-e2e-repair", env: "prod" }),
    });
    expect((await response.json()).count).toBe(1);
    const completed = await waitFor(() => read("COMPLETED"));
    expect(completed.output).toEqual([1, "online", "fixed"]);
    expect([commits, executions, otherExecutions]).toEqual([1, 3, 3]);
  });

  test("health and built-in inspector UI work", async () => {
    const h = (await fetch(`${VEIN_URL}/health`).then((r) => r.json())) as any;
    expect(h.engine).toBe("vein");
    expect(h.language).toBe("blood");
    expect(h.functions).toBe(registeredFunctions.length);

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
    const path = VEIN_URL + "/v1/runs/" + completedRun.id;
    const compact = await fetch(path + "?compact=true").then(r => r.json());
    expect(compact).not.toHaveProperty("event");
    const summary = compact.steps.find((s: any) => s.stepId.endsWith("step-one"));
    expect(summary.durationMs).toBeNumber();
    const id = encodeURIComponent(summary.stepId);
    expect(await fetch(path + "/steps/" + id).then(r => r.json())).toEqual(completedRun.steps[summary.stepId]);
    const first = await fetch(path + "/logs?limit=1&stepId=" + id).then(r => r.json());
    expect(first.total).toBe(2);
    expect(first.logs).toHaveLength(1);
    expect(first.logs[0]).toMatchObject({ message: "Started café", meta: { authorization: "[REDACTED]", count: 2 } });
    const last = await fetch(path + "/logs?cursor=" + first.nextCursor + "&q=TASK&level=warn").then(r => r.json());
    expect(last.logs[0].message).toBe("Finished task");
    expect(last.nextCursor).toBeNull();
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

    expect(parentRun.output).toEqual({ parentSaw: "hello Blood", user: { id: "operator" }, version: "v2" });
  });

  test("step.invoke resumes the parent with a catchable timeout", async () => {
    await vein.send({ name: "test/invoke-timeout", data: {} });
    const run = await waitFor(async () => {
      const runs = await fetch(`${VEIN_URL}/v1/runs`).then(r => r.json());
      return runs.data.find((r: any) => r.functionId === "vein-e2e-invoke-timeout" && r.status === "COMPLETED");
    });
    expect(run.output).toEqual(["TimeoutError", "TimeoutError", "slow-child"]);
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

  test("a handler rejection commits started sibling writes before retry", async () => {
    await vein.send({ name: "test/retry-writes", data: {} });
    const done = await waitFor(async () => {
      const runs = await fetch(`${VEIN_URL}/v1/runs`).then(r => r.json());
      return runs.data.find((r: any) => r.functionId === "vein-e2e-retry-writes" && r.status === "COMPLETED");
    });
    expect(done.output).toEqual({ sum: 3, attempt: 1 });
    expect(startedWrites).toEqual(["write", "slow"]);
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
    await waitFor(() => onFailureReceived.length > 0);
    expect(onFailureReceived).toEqual([{
      fnId: "vein-e2e-fatal-job", name: "NonRetriableError", hasStack: true, msg: "Invalid input — do not retry",
    }]);
    await vein.send({ name: "test/fatal", data: { insideStep: true } });
    await waitFor(() => onFailureReceived.length === 2);
    expect(onFailureReceived[1]).toEqual({
      fnId: "vein-e2e-fatal-job", name: "NonRetriableError", hasStack: true, msg: "Step failed",
    });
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
