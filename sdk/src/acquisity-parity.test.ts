import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { fetch as durableFetch, Inngest, InngestMiddleware, NonRetriableError, serializeError, serve, StepError, TestEngine } from "./index.js";
import { getAsyncCtx } from "./experimental.js";

test("top-level fetch is durable, nested fetch stays inside its step, parallel scopes stay separate", async () => {
  let calls = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(String(++calls)) });
  try {
    expect(await (await durableFetch(server.url)).text()).toBe("1");
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step, runId }) => {
      const ctx = await getAsyncCtx();
      expect(ctx?.execution.ctx.runId).toBe(runId);
      expect(ctx?.executingStep).toBeUndefined();
      const response = await durableFetch(server.url);
      const ids = await Promise.all(["a", "b"].map(id => step.run(id, async () => {
        await durableFetch(server.url);
        const scope = await getAsyncCtx();
        expect(scope?.execution.executingStep.id).toBe(id);
        return scope?.executingStep.id;
      })));
      return [await response.text(), ...ids];
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.result).toEqual(["2", "a", "b"]);
    expect(calls).toBe(4);
    expect(await getAsyncCtx()).toBeUndefined();
  } finally { server.stop(true); }
});

test("middleware transforms step errors before commit and observes the transformed error", async () => {
  const seen: string[] = [];
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "observe", init: () => ({ onFunctionRun: () => ({
      transformOutput({ result, step }) {
        seen.push(step.id, result.error.message);
        return { result: { error: new NonRetriableError("public", { cause: new Error("inner") }) } };
      },
      finished({ result }) { seen.push(result.error.message); },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    step.run("bad", () => { throw new Error("private"); }));
  const res = await serve({ client, functions: [fn] }).POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: { name: "go" } }),
  }));
  expect(res.status).toBe(206);
  expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  const [op] = await res.json();
  expect(op.error.message).toBe("public");
  expect(op.error.cause.message).toBe("inner");
  expect(seen).toEqual(["bad", "private", "public"]);
});

test("StepError restores nested causes and tolerates message-only diagnostics and cycles", () => {
  const inner = new Error("root");
  inner.cause = inner;
  const data = JSON.parse(JSON.stringify(serializeError(new TypeError("outer", { cause: inner }))));
  const err = new StepError("call", data);
  expect([err.stepId, err.name, err.message]).toEqual(["call", "TypeError", "outer"]);
  expect(err.cause).toBeInstanceOf(Error);
  expect((err.cause as Error).message).toBe("root");
  expect(new StepError("task", { message: "simple" }).message).toBe("simple");
});

test("send env overrides apply only to that delivery", async () => {
  const headers: (string | null)[] = [];
  const client = new Inngest({ id: "app", env: "default", fetch: (async (_, init) => {
    headers.push(new Headers(init?.headers).get("x-inngest-env"));
    return Response.json({ ids: ["1"] });
  }) as typeof fetch });
  const event = { name: "go", data: {} };
  await client.send(event, { env: "branch" });
  await client.send(event);
  expect(headers).toEqual(["branch", "default"]);
});

test("replay suppresses logs until the last saved step, preserving fresh callback logs", async () => {
  const logs: string[] = [];
  const logger = Object.freeze({ info: (s: string) => logs.push(s), warn() {}, error() {}, debug() {} });
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ logger, step }) => {
    logger.info("start");
    await step.run("first", () => logger.info("first"));
    logger.info("middle");
    await step.run("second", () => logger.info("second"));
    logger.info("end");
  });
  const out = await new TestEngine({ function: fn, logger }).execute();
  expect(out.error).toBeUndefined();
  expect(logs).toEqual(["start", "first", "middle", "second", "end"]);
});

test("signed failure alias accepts both branch keys and restores the trigger batch", async () => {
  const previous = process.env.INNGEST_SIGNING_KEY_FALLBACK;
  const previousVein = process.env.VEIN_SIGNING_KEY_FALLBACK;
  process.env.VEIN_SIGNING_KEY_FALLBACK = "";
  process.env.INNGEST_SIGNING_KEY_FALLBACK = "signkey-branch-old";
  try {
    const client = new Inngest({ id: "app", isDev: false });
    const fn = client.createFunction({
      id: "task", onFailure: ({ events, error }) => [events.map(e => e.name), (error.cause as Error).message],
    }, { event: "go" }, () => "wrong");
    const api = serve({ client, functions: [fn], signingKey: "signkey-branch-new" });
    const body = JSON.stringify({ event: { name: "inngest/function.failed", data: {
      event: { name: "go" }, events: [{ name: "go" }, { name: "next" }],
      error: { message: "failed", cause: { message: "inner" } },
    } } });
    for (const key of ["new", "old", "signkey-branch-new", "signkey-branch-old", "bad"]) {
      const t = Math.floor(Date.now() / 1000);
      const s = createHmac("sha256", key).update(body + t).digest("hex");
      const res = await api.POST(new Request("http://localhost/?fnId=app-task-failure", {
        method: "POST", body, headers: { "x-inngest-signature": `t=${t}&s=${s}` },
      }));
      expect(res.status).toBe(key === "bad" ? 401 : 200);
      if (res.ok) expect(await res.json()).toEqual([["go", "next"], "inner"]);
    }
  } finally {
    if (previousVein === undefined) delete process.env.VEIN_SIGNING_KEY_FALLBACK;
    else process.env.VEIN_SIGNING_KEY_FALLBACK = previousVein;
    if (previous === undefined) delete process.env.INNGEST_SIGNING_KEY_FALLBACK;
    else process.env.INNGEST_SIGNING_KEY_FALLBACK = previous;
  }
});

test("middleware can await fetch before execution and during error cleanup", async () => {
  const calls: string[] = [];
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "transport", init: () => ({ onFunctionRun: () => ({
      async beforeExecution() { calls.push(await (await durableFetch("data:,before")).text()); },
      async finished() { calls.push(await (await durableFetch("data:,finished")).text()); },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task", retries: 0 }, { event: "go" }, ({ step }) =>
    step.run("fail", () => { throw new Error("failed"); }));
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error?.message).toBe("failed");
  expect(calls).toEqual(["before", "finished", "before", "finished"]);
});

test("thrown thenables cannot stall error hooks or discard parallel writes", async () => {
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task", retries: 0 }, { event: "go" }, ({ step }) =>
    Promise.all([
      step.run("write", () => 42),
      step.run("bad", () => { throw { message: "provider", then() {} }; }),
    ]));
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error?.message).toBe("provider");
  expect(out.steps.write).toEqual({ data: 42 });
});

test("parallel exported fetch calls capture each body before shared options change", async () => {
  const bodies: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const body = await req.text();
    bodies.push(body);
    return new Response(body);
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async () => {
      const init = { method: "POST", body: "first" };
      const first = durableFetch(server.url, init);
      init.body = "second";
      const second = durableFetch(server.url, init);
      return Promise.all([first, second].map(async res => (await res).text()));
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(bodies.sort()).toEqual(["first", "second"]);
    expect(out.result).toEqual(["first", "second"]);
  } finally { server.stop(true); }
});

test("send middleware fetches do not trigger replay after delivery", async () => {
  let deliveries = 0;
  const client = new Inngest({
    id: "app",
    fetch: (async () => Response.json({ ids: [String(++deliveries)] })) as typeof fetch,
    middleware: [new InngestMiddleware({ name: "audit", init: () => ({
      onSendEvent: () => ({
        async transformOutput() { await durableFetch("data:,sent"); },
      }),
    }) })],
  });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, () =>
    client.send({ name: "downstream", data: {} }));
  const out = await new TestEngine({ function: fn }).execute();
  expect(deliveries).toBe(1);
  expect(out.result).toEqual({ ids: ["1"] });
  expect(out.turns).toBe(1);
});

test("lazy step results retain the active callback scope while resolving", async () => {
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    step.run("lazy", () => ({
      async then(resolve: (value: string) => void) {
        const response = await durableFetch("data:,done");
        resolve((await getAsyncCtx())?.executingStep.id + "-" + await response.text());
      },
    })));
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toBe("lazy-done");
  expect(out.turns).toBe(2);
}, 1500);

test("logger and child transports never consume business fetch IDs", async () => {
  const calls: string[] = [];
  function audit() {
    calls.push("audit");
    void durableFetch("data:,audit");
  }
  const logger = Object.assign(audit, { info: audit, warn: audit, debug: audit, error: audit, child: () => logger });
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ logger }) => {
    logger.info("start");
    logger.child!({}).info("child");
    (logger as typeof audit & typeof logger)();
    return (await durableFetch("data:,business")).text();
  });
  const out = await new TestEngine({ function: fn, logger }).execute();
  expect(out.result).toBe("business");
  expect(out.opcodes.map(op => op.id)).toEqual(["__vein:fetch:0"]);
  expect(calls).toHaveLength(3);
});

test("finished releases resources once after all parallel writes settle", async () => {
  let closed = 0;
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "db", init: () => ({ onFunctionRun: () => ({
      finished() { closed++; },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) => Promise.all([
    step.run("a", () => { throw Error("a"); }),
    step.run("b", () => { throw Error("b"); }),
    step.run("write", async () => {
      await Bun.sleep(10);
      if (closed) throw Error("closed");
      return 42;
    }),
  ]));
  const res = await serve({ client, functions: [fn] }).POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: { name: "go" } }),
  }));
  expect((await res.json())[2]).toMatchObject({ op: "StepRun", data: 42 });
  expect(closed).toBe(1);
});

test("pull sync replies with the branch key convention used by the sender", async () => {
  const client = new Inngest({ id: "app", isDev: false });
  const api = serve({ client, functions: [], signingKey: "signkey-branch-new", serveHost: "https://example.com" });
  for (const key of ["new", "signkey-branch-new"]) {
    const t = String(Math.floor(Date.now() / 1000));
    const sign = (message: string) => createHmac("sha256", key).update(message).digest("hex");
    const res = await api.PUT(new Request("https://example.com/api", { method: "PUT", headers: {
      "x-vein-pull-sync": "1", "x-vein-ownership-challenge": "nonce",
      "x-inngest-signature": `t=${t}&s=${sign(t)}`,
    } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-vein-ownership-proof")).toBe(sign("nonce:https://example.com/api"));
  }
});

test("codecs can fetch during encoding, replay and event decoding without repeating writes", async () => {
  const calls = new Set<string>();
  async function transport(phase: string) {
    calls.add(await (await durableFetch("data:," + phase)).text());
  }
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "codec", init: () => ({ onFunctionRun: () => ({
      stepCodec: {
        async encode(_, value) { await transport("encode"); return value; },
        async decode(_, value) { await transport("decode"); return value; },
        async event(value) { await transport("event"); return value; },
      },
    }) }) }),
  ] });
  let writes = 0;
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
    const saved = await step.run("write", () => ++writes);
    const event = await step.waitForEvent("wait", { event: "done", timeout: "1s" });
    return [saved, event?.name];
  });
  const out = await new TestEngine({ function: fn, waitForEventMocks: { wait: { name: "done", data: {} } } }).execute();
  expect(out.result).toEqual([1, "done"]);
  expect(writes).toBe(1);
  expect([...calls]).toEqual(["encode", "decode", "event"]);
}, 1500);

test("replay logging waits for control release and leaves middleware diagnostics visible", async () => {
  const logged: string[] = [];
  const logger = { info: (s: string) => logged.push(s), error: (s: string) => logged.push(s), debug() {}, warn() {} };
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "observe", init: () => ({ onFunctionRun: ({ ctx }) => ({
      beforeExecution() { ctx.logger.info("before"); },
      finished() { throw Error("cleanup"); },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step, logger }) => {
    const wait = step.sleep("wait", "1s");
    await step.run("a", () => 1);
    logger.info("after-a");
    await wait;
    logger.info("after-wait");
  });
  const out = await new TestEngine({ function: fn, logger }).execute();
  expect(out.error).toBeUndefined();
  expect(logged).toEqual(["before", "before", "after-a", "before", "after-wait", "Middleware finished failed"]);
});

test("output transforms follow sibling completion and finished reports the active retry", async () => {
  const order: string[] = [];
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "observe", init: () => ({ onFunctionRun: () => ({
      afterExecution() { order.push("after"); },
      transformOutput({ step }) { order.push(step.id); },
      finished({ result }) { order.push(result.error.message); },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) => Promise.all([
    step.run("terminal", () => { throw new NonRetriableError("fatal"); }),
    step.run("transient", () => { throw Error("retry"); }),
    step.run("write", async () => { await Bun.sleep(5); order.push("write"); }),
  ]));
  const res = await serve({ client, functions: [fn] }).POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: { name: "go" } }),
  }));
  expect(res.status).toBe(206);
  expect(order).toEqual(["write", "after", "terminal", "transient", "retry"]);
});

test("replayed failures preserve absent causes and invalid notifications fail permanently", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task", onFailure: () => "handled" }, { event: "go" },
    ({ step }) => step.run("bad", () => 1));
  const api = serve({ client, functions: [fn] });
  const post = (id: string, body: unknown) => api.POST(new Request("http://localhost/?fnId=" + id, {
    method: "POST", body: JSON.stringify(body),
  }));
  const res = await post("task", { event: { name: "go" }, steps: { bad: { error: { message: "failed" } } } });
  expect(res.status).toBe(500);
  expect(await res.json()).not.toHaveProperty("cause");
  const event = { name: "inngest/function.failed", data: { function_id: "task", event: { name: "go" } } };
  expect(await (await post("task", { event })).json()).toBe("handled");
  const bad = await post("task-failure", { event: { ...event, data: { event: {} } } });
  expect(bad.status).toBe(400);
  expect((await post("task-failure", { event: { ...event, data: {} } })).status).toBe(400);
  expect(bad.headers.get("x-inngest-no-retry")).toBe("true");
});

test("Cloudflare reads the fallback binding and rejects prefix-only secrets", async () => {
  const { serve: cloudflare } = await import("./cloudflare.js");
  const client = new Inngest({ id: "app", isDev: false });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, () => "ok");
  const worker = cloudflare({ client, functions: [fn] });
  const body = JSON.stringify({ event: { name: "go" } });
  for (const key of ["old", "signkey-branch-"]) {
    const t = Math.floor(Date.now() / 1000);
    const s = createHmac("sha256", key).update(body + t).digest("hex");
    const res = await worker(new Request("https://example.com/?fnId=task", {
      method: "POST", body, headers: { "x-inngest-signature": `t=${t}&s=${s}` },
    }), { VEIN_SIGNING_KEY: "new", VEIN_SIGNING_KEY_FALLBACK: "", INNGEST_SIGNING_KEY_FALLBACK: key });
    expect(res.status).toBe(key === "old" ? 200 : 401);
  }
});
