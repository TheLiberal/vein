import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import {
  createStepTools, encryptionMiddleware, Inngest, InngestMiddleware, NonRetriableError, RetryAfterError, serve, TestEngine,
} from "./index.js";
import { getAsyncCtx } from "./experimental.js";

function post(event: any, steps = {}, run_id = "run") {
  return new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event, steps, ctx: { run_id } }),
  });
}

test("forced streaming preserves slow HTTP status, retry headers and opcodes", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ event, step }) => {
    await Bun.sleep(45);
    if (event.data === 400) throw new NonRetriableError("stop");
    if (event.data === 500) throw new RetryAfterError("later", "2m");
    return step.run("slow", () => 1);
  });
  const handler = serve({ client, functions: [fn], streaming: "force" });
  for (const status of [206, 400, 500]) {
    const res = await handler.POST(post({ name: "go", data: status }));
    expect(res.status).toBe(status);
    if (status === 206) expect((await res.json())[0].op).toBe("StepRun");
    if (status === 400) expect(res.headers.get("x-inngest-no-retry")).toBe("true");
    if (status === 500) expect(res.headers.get("retry-after")).toBe("120");
  }
});

test("strict encryption authenticates event identity, step ID and run ID", async () => {
  for (const key of ["", "passphrase", new Uint8Array(31)]) {
    expect(() => encryptionMiddleware({ key })).toThrow();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let event: any;
  const sender = new Inngest({
    id: "sender", middleware: [encryptionMiddleware({ key: btoa(String.fromCharCode(...bytes)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await sender.send({ name: "go", data: { number: 123 } });
  const client = new Inngest({ id: "receiver", isDev: true, middleware: [encryptionMiddleware({ key: bytes })] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step, event }) =>
    Promise.all([step.run("a", () => ({ data: event.data.number })), step.run("b", () => ({ error: "none" }))]));
  const { POST } = serve({ client, functions: [fn] });
  const first = await POST(post(event));
  expect(first.status).toBe(206);
  const steps = Object.fromEntries((await first.json()).map((op: any) => [op.id, { data: op.data }]));
  expect(steps.a.data.__vein_enc_v1).toBe(true);
  expect(await (await POST(post(event, steps))).json()).toEqual([{ data: 123 }, { error: "none" }]);
  const { iv, ct } = event.data;
  const corrupted = Buffer.from(ct, "base64");
  corrupted[0] ^= 1;
  for (const req of [
    post({ ...event, data: { iv, ct } }),
    post({ ...event, data: { ...event.data, iv: iv.slice(4) } }),
    post({ ...event, data: { ...event.data, ct: corrupted.toString("base64") } }),
    post({ ...event, data: {} }), post({ ...event, id: "different" }),
    post({ ...event, name: "other" }), post({ ...event, data: { ...event.data, ct: "bad" } }),
    post(event, { ...steps, a: steps.b }), post(event, steps, "another"),
    post(event, { ...steps, a: { data: 123 } }),
  ]) expect((await POST(req)).status).toBe(400);
});

test("parallel TestEngine runs share initialization and isolate context across awaits", async () => {
  const log: string[] = [];
  let initialized = 0;
  const mw = (name: string) => new InngestMiddleware({ name, init: async () => {
    initialized++;
    return {
      onFunctionRun: () => ({
        transformInput: () => ({ ctx: { tag: "ok" } }),
        afterExecution: () => { log.push(name); },
        transformOutput: ({ result }) => ({ result: { data: result.data + name } }),
      }),
    };
  } });
  const client = new Inngest({ id: "test", middleware: [mw("A")] });
  const fn = client.createFunction({ id: "task", middleware: [mw("B")] }, { event: "go" }, async ({ step, runId }) => {
    const result = await step.run("x", async () => {
      await Bun.sleep(5);
      return { data: (await getAsyncCtx())?.runId };
    });
    const error = await step.run("y", () => ({ error: "none" }));
    return [runId, result.data, error.error, (await getAsyncCtx())?.tag].join("-");
  });
  const results = await Promise.all(["one", "two"].map(runId => new TestEngine({ function: fn, runId }).execute()));
  expect(results.map(r => r.result)).toEqual(["one-one-none-okBA", "two-two-none-okBA"]);
  expect(initialized).toBe(2);
  expect(log.join("")).toBe("BA".repeat(6));
  expect(await getAsyncCtx()).toBeUndefined();
});

test("fetch and client-side inference run once and replay through later turns", async () => {
  let calls = 0;
  const server = Bun.serve({ port: 0, fetch() {
    calls++;
    return new Response(new Uint8Array([0, 255]), { status: 201, headers: { "x-test": "yes" } });
  } });
  try {
    const client = new Inngest({ id: "test" });
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
      const response = await step.fetch(server.url);
      const inference = await step.ai.infer("infer", { run: () => ++calls });
      await step.sleep("next", 1);
      return [response.status, response.headers.get("x-test"), ...new Uint8Array(await response.arrayBuffer()), inference];
    });
    expect((await new TestEngine({ function: fn }).execute()).result).toEqual([201, "yes", 0, 255, 2]);
    expect(calls).toBe(2);
  } finally { server.stop(true); }
});

test("encrypted branches run once and function-scoped send hooks protect emitted data", async () => {
  const encryption = encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) });
  let event: any;
  const sender = new Inngest({
    id: "source", middleware: [encryption],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await sender.send({ name: "go", data: { secret: "sensitive" } });
  const receiver = new Inngest({ id: "receiver" });
  const effects: string[] = [];
  const fn = receiver.createFunction({ id: "task", middleware: [encryption] }, { event: "go" }, async ({ step, event }) => {
    await Promise.all(["a", "b"].map(async key => {
      await step.run(key, () => key);
      await step.run(key + "-effect", async () => {
        effects.push(key);
        await Bun.sleep(key === "a" ? 5 : 10);
      });
    }));
    return step.sendEvent("emit", { name: "done", data: event.data });
  });
  const run = await new TestEngine({ function: fn, events: event }).execute();
  expect(run.error).toBeUndefined();
  expect(effects.sort()).toEqual(["a", "b"]);
  expect(run.sentEvents[0].data.__vein_enc_v1).toBe(true);
  expect(JSON.stringify(run.sentEvents)).not.toContain("sensitive");
});

test("middleware retries failed init and slow step errors keep Retry-After", async () => {
  let count = 0;
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "flaky", init: async () => {
      if (++count === 1) throw new Error("transient");
      return {};
    } }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    step.run("slow", async () => { await Bun.sleep(45); throw new RetryAfterError("later", "2m"); }));
  const { POST } = serve({ client, functions: [fn], streaming: "force" });
  const request = () => POST(post({ name: "go", data: {} }));
  expect((await request()).status).toBe(500);
  const retry = await request();
  expect(retry.status).toBe(206);
  expect(retry.headers.get("retry-after")).toBe("120");
  expect(count).toBe(2);
});

test("TestEngine commits successes across retries and replays terminal step errors", async () => {
  let successes = 0;
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task", retries: 3 }, { event: "go" }, async ({ step, attempt }) => {
    try {
      await Promise.all([step.run("done", () => ++successes), step.run("fail", () => {
        if (!attempt) throw new Error("retry");
        throw new NonRetriableError("terminal");
      })]);
    } catch (error) { return (error as Error).message; }
  });
  const run = await new TestEngine({ function: fn }).execute();
  expect(run.result).toBe("terminal");
  expect(run.turns).toBe(3);
  expect(successes).toBe(1);
});

test("nested fetch uses its enclosing step while a parallel standalone fetch stays durable", async () => {
  let calls = 0;
  const server = Bun.serve({ port: 0, fetch() {
    calls++;
    return new Response("ok", { status: 201 });
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
      const nested = async () => {
        await Bun.sleep(1);
        return (await step.fetch(server.url)).status;
      };
      const statuses = await Promise.all([
        step.run("outer", nested),
        step.ai.wrap("wrapped", nested),
        step.fetch(server.url).then(res => res.status),
      ]);
      await step.sleep("next", 1);
      return statuses;
    });
    const run = await new TestEngine({ function: fn }).execute();
    expect(run.result).toEqual([201, 201, 201]);
    expect(calls).toBe(3);
    expect(Object.keys(run.steps).sort()).toEqual(["__vein:fetch:0", "next", "outer", "wrapped"]);
  } finally { server.stop(true); }
});

test("encrypted events must match the declared trigger, batch and wait types", async () => {
  const events: any[] = [];
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      events.push(...JSON.parse(String(init?.body)));
      return Response.json({ ids: events.map(e => e.id) });
    },
  });
  await client.send(["start", "other", "approved"].map(name => ({ name, data: {} })));
  const [start, other, approved] = events;
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => {
    const options = { event: "approved", timeout: "1h" as const };
    const pending = step.waitForEvent("wait", options);
    options.event = "other";
    return pending;
  });
  const { POST } = serve({ client, functions: [fn] });
  const wait = (data: any) => ({ wait: { data } });
  expect((await POST(post(other, wait(approved)))).status).toBe(400);
  expect((await POST(post(start, wait(other)))).status).toBe(400);
  expect((await POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: start, events: [start, other], steps: wait(approved) }),
  }))).status).toBe(400);
  expect((await POST(post(start, wait(approved)))).status).toBe(200);
});

test("encrypted replay assigns duplicate IDs in registration order across parallel branches", async () => {
  let event: any;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const keys = Array.from({ length: 8 }, (_, i) => String(i));
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
    Promise.all(keys.map(async key => {
      await step.run(key, () => key.repeat(1 + Number(key) * 1024));
      return step.run("effect", () => key);
    })));
  const { POST } = serve({ client, functions: [fn] });
  const steps: Record<string, unknown> = {};
  for (let turn = 0; turn < 12; turn++) {
    const response = await POST(post(event, steps));
    if (response.status === 200) {
      expect(await response.json()).toEqual(keys);
      return;
    }
    expect(response.status).toBe(206);
    for (const op of await response.json()) steps[op.id] = { data: op.data };
  }
  throw new Error("Parallel steps did not finish");
});

test("explicit IDs cannot alias duplicate or fetch keys", async () => {
  let calls = 0;
  const server = Bun.serve({ port: 0, fetch: () => new Response(String(++calls)) });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
      const results: string[] = [];
      for (const id of ["fetch:1", "__vein:fetch:0", "fetch", "fetch", "__vein:step:1:fetch"]) {
        results.push(await step.run(id, () => id + results.length));
      }
      results.push(await (await step.fetch(server.url)).text());
      results.push(await (await step.fetch(server.url)).text());
      return results;
    });
    const run = await new TestEngine({ function: fn }).execute();
    expect(run.result).toEqual(["fetch:10", "__vein:fetch:01", "fetch2", "fetch3", "__vein:step:1:fetch4", "1", "2"]);
    expect(calls).toBe(2);
  } finally { server.stop(true); }
});

test("handler and step retry delays use milliseconds for numbers and accept weeks", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step, event }) => {
    const fail = () => { throw new RetryAfterError("later", event.data.delay); };
    return event.data.step ? step.run("fail", fail) : fail();
  });
  const { POST } = serve({ client, functions: [fn] });
  for (const step of [true, false]) {
    for (const [delay, expected] of [[1500, "2"], ["1500ms", "2"], ["1w", "604800"], ["120", "120"], ["1h30m", "5400"]]) {
      const response = await POST(post({ name: "start", data: { step, delay } }));
      expect(response.headers.get("retry-after")).toBe(expected);
    }
  }
});

test("TestEngine shares retry budget between middleware and handler failures", async () => {
  let init = 0;
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "flaky", init: () => {
      if (++init === 1) throw new Error("transient");
      return {};
    } }),
  ] });
  const fn = client.createFunction({ id: "task", retries: 2 }, { event: "start" }, ({ attempt }) => {
    if (attempt === 1) throw new RetryAfterError("later", 1500);
    return attempt;
  });
  const run = await new TestEngine({ function: fn }).execute();
  expect(run.result).toBe(2);
  expect(run.turns).toBe(3);
});

test("mixed-client serve uses the function client's encryption and transport for step.sendEvent", async () => {
  const sent: any[] = [];
  const encrypted = new Inngest({
    id: "private", middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      const [event] = JSON.parse(String(init?.body));
      sent.push(event);
      return Response.json({ ids: [event.id] });
    },
  });
  const plain = new Inngest({
    id: "public", isDev: true,
    fetch: async () => { throw new Error("Unexpected send through registration client"); },
  });
  const fn = encrypted.createFunction({ id: "task" }, { event: "start" }, ({ step, event }) =>
    step.sendEvent("emit", { name: "done", data: event.data }));
  const { POST } = serve({ client: plain, functions: [fn] });
  await encrypted.send({ name: "start", data: { secret: "sensitive" } });
  const response = await POST(post(sent[0]));
  expect(response.status).toBe(206);
  expect((await response.json())[0].op).toBe("StepRun");
  expect(sent[1].name).toBe("done");
  expect(sent[1].data.__vein_enc_v1).toBe(true);
  expect(JSON.stringify(sent)).not.toContain("sensitive");
});

test("encrypted replay authenticates before parallel control, side effects and errors", async () => {
  let event: any;
  let effects = 0;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const task = (kind: string, fail = false) => {
    const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
      const first = async () => {
        if (kind === "wait") await step.waitForEvent("a", { event: "start", timeout: "1h" });
        else if (kind === "send") await step.sendEvent("a", { name: "done", data: {} });
        else await step.run("a", () => "value");
        await step.run("follow", () => ++effects);
      };
      return Promise.all([
        fail ? step.run("fail", () => { effects++; throw new Error("transient"); }) : step.sleep("b", "7d"),
        first(),
      ]);
    });
    return serve({ client, functions: [fn] }).POST;
  };
  const run = task("run");
  const ops = await (await run(post(event))).json();
  const data = ops.find((op: any) => op.id === "a").data;
  const invalid = { ...data, ct: "bad" };
  for (const kind of ["run", "wait", "send"]) {
    for (const fail of [true, false]) {
      const value = kind === "wait" ? { ...event, data: invalid } : invalid;
      const res = await task(kind, fail)(post(event, { a: { data: value } }));
      expect(res.status).toBe(400);
      expect(res.headers.get("x-inngest-no-retry")).toBe("true");
    }
  }
  expect(effects).toBe(0);
  const next = await run(post(event, { a: { data } }));
  const follow = await next.json();
  expect(follow.map((op: any) => op.id)).toEqual(["follow"]);
  const sleep = await run(post(event, { a: { data }, follow: { data: follow[0].data } }));
  expect((await sleep.json()).map((op: any) => op.id)).toEqual(["b"]);
  expect(effects).toBe(1);
});

test("retrying a prerequisite preserves branch identity for duplicate steps and fetch", async () => {
  const calls: string[] = [];
  const server = Bun.serve({ port: 0, fetch(req) {
    const key = new URL(req.url).pathname.slice(1);
    calls.push(key);
    return new Response(key);
  } });
  try {
    for (const encrypted of [true, false]) {
      let event: any;
      const client = new Inngest({
        id: "app", middleware: encrypted ? [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })] : [],
        fetch: async (_, init) => {
          [event] = JSON.parse(String(init?.body));
          return Response.json({ ids: [event.id] });
        },
      });
      await client.send({ name: "start", data: {}, id: "start" });
      const fn = client.createFunction({ id: "task", retries: 1 }, { event: "start" }, ({ step, attempt }) =>
        Promise.all(["A", "B"].map(async key => {
          await step.run(key, () => {
            if (key === "A" && !attempt) throw new Error("retry");
          });
          const saved = await step.run("effect", () => key);
          return [saved, await (await step.fetch(new URL(key, server.url))).text()];
        })));
      const run = await new TestEngine({ function: fn, events: event }).execute();
      expect(run.result).toEqual([["A", "A"], ["B", "B"]]);
      expect(calls.splice(0).sort()).toEqual(["A", "B"]);
    }
  } finally { server.stop(true); }
});

test("chained encrypted replay rejects before fresh callbacks or sends", async () => {
  let event: any;
  let effects = 0;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => Promise.all([
    step.run("fresh", () => ++effects),
    step.sendEvent("emit", { name: "done", data: {} }),
    (async () => {
      await step.run("a", () => 1);
      await step.run("b", () => 2);
    })(),
  ]));
  const { POST } = serve({ client, functions: [fn] });
  const initial = event;
  const ops = await (await POST(post(initial))).json();
  const data = ops.find((op: any) => op.id === "a").data;
  effects = 0;
  event = initial;
  expect((await POST(post(initial, { a: { data }, b: { data } }))).status).toBe(400);
  expect(effects).toBe(0);
  expect(event).toBe(initial);
});

test("function send transforms are encrypted before transport", async () => {
  const sent: any[] = [];
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      const [event] = JSON.parse(String(init?.body));
      sent.push(event);
      return Response.json({ ids: [event.id] });
    },
  });
  const add = new InngestMiddleware({ name: "add", init: () => ({ onSendEvent: () => ({
    transformInput: ({ payloads }) => ({
      payloads: payloads.map(p => ({ ...p, data: { ...p.data, note: "confidential" } })),
    }),
  }) }) });
  const fn = client.createFunction({ id: "task", middleware: [add] }, { event: "start" }, ({ step }) =>
    step.sendEvent("emit", { name: "done", data: {} }));
  await client.send({ name: "start", data: {} });
  await serve({ client, functions: [fn] }).POST(post(sent[0]));
  expect(JSON.stringify(sent[1])).not.toContain("confidential");
  const receiver = client.createFunction({ id: "task" }, { event: "done" }, ({ event }) => event.data.note);
  expect(await (await serve({ client, functions: [receiver] }).POST(post(sent[1]))).json()).toBe("confidential");
});

test("empty retry messages still yield valid StepError opcodes", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
    step.run("fail", () => { throw new RetryAfterError("", 1500); }));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "start", data: {} }));
  expect(res.headers.get("retry-after")).toBe("2");
  expect((await res.json())[0].error.message).toBe("RetryAfterError");
});

test("encrypted replay keeps protocol StepError catchable and rejects malformed envelopes", async () => {
  let event: any;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const steps = { a: { error: { name: "Error", message: "boom" } } };
  for (const parallel of [false, true]) {
    const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
      const handled = step.run("a", () => 1).catch(error => error.name);
      return parallel ? Promise.all([step.sleep("b", "7d"), handled]) : handled;
    });
    const { POST } = serve({ client, functions: [fn] });
    const res = await POST(post(event, steps));
    expect(res.status).toBe(parallel ? 206 : 200);
    if (!parallel) expect(await res.json()).toBe("Error");
    expect((await POST(post(event, { a: { error: "bad" } }))).status).toBe(400);
    expect((await POST(post(event, { a: { data: {} } }))).status).toBe(400);
  }
  let effects = 0;
  for (const until of [false, true]) {
    const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => Promise.all([
      step.sleep("control", "7d"),
      step.run("effect", () => ++effects),
      (async () => {
        if (until) await step.sleepUntil("a", 0);
        else await step.sleep("a", "1s");
        await step.run("c", () => 1);
      })(),
    ]));
    const { POST } = serve({ client, functions: [fn] });
    const res = await POST(post(event, { a: { data: null }, c: { data: {} } }));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-inngest-no-retry")).toBe("true");
    expect(effects).toBe(0);
  }
});

test("failed prerequisites cannot reorder parallel invocations or encrypted sleep branches", async () => {
  const client = new Inngest({ id: "app" });
  const invoke = client.createFunction({ id: "invoke", retries: 1 }, { event: "start" }, ({ step, attempt }) =>
    Promise.all(["A", "B"].map(async key => {
      await step.run("prep-" + key, () => {
        if (!attempt && key === "A") throw new Error("retry");
      });
      return step.invoke("child", { function: key });
    })));
  const result = await new TestEngine({ function: invoke }).execute();
  expect(result.opcodes.filter(op => op.op === "InvokeFunction").map(op => op.opts?.function_id)).toEqual(["A", "B"]);

  let event: any;
  const encrypted = new Inngest({
    id: "app", middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await encrypted.send({ name: "start", data: {} });
  const calls: string[] = [];
  const sleep = encrypted.createFunction({ id: "sleep", retries: 1 }, { event: "start" }, ({ step, attempt }) =>
    Promise.all(["A", "B"].map(async key => {
      await step.run("prep-" + key, () => {
        if (!attempt && key === "A") throw new Error("retry");
      });
      await step.sleep("nap-" + key, 1);
      return step.run("effect", () => { calls.push(key); return key; });
    })));
  const slept = await new TestEngine({ function: sleep, events: event }).execute();
  expect(slept.result).toEqual(["A", "B"]);
  expect(calls).toEqual(["A", "B"]);
});

test("encrypted handlers require a run identity before any work", async () => {
  let event: any;
  let calls = 0;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, () => ++calls);
  const { POST } = serve({ client, functions: [fn] });
  for (const runId of ["", "  "]) {
    expect((await POST(post(event, {}, runId))).status).toBe(400);
  }
  expect(calls).toBe(0);
});

test("TestEngine isolates middleware mutations between deliveries and from caller fixtures", async () => {
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "mutate", init: () => ({ onFunctionRun: () => ({
      transformInput: ({ ctx, steps }) => {
        ctx.event.data.n++;
        steps.cached.data.n++;
      },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ event, events, step }) => {
    const cached = await step.run("cached", () => ({ n: 0 }));
    await step.run("first", () => 1);
    await step.run("second", () => 2);
    return [event.data.n, events[0].data.n, cached.n];
  });
  const events = { name: "start", data: { n: 0 } };
  const steps = { cached: { data: { n: 0 } } };
  const run = await new TestEngine({ function: fn, events, steps }).execute();
  expect(run.result).toEqual([1, 0, 1]);
  expect(events.data.n).toBe(0);
  expect(steps.cached.data.n).toBe(0);
});

test("failed batch authentication never releases a valid sibling continuation", async () => {
  let event: any;
  const client = new Inngest({
    id: "app", isDev: true, middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      [event] = JSON.parse(String(init?.body));
      return Response.json({ ids: [event.id] });
    },
  });
  await client.send({ name: "start", data: {} });
  const released: string[] = [];
  for (const stagger of [false, true]) {
    const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
      Promise.all(["a", "b"].map(async key => {
        if (stagger && key === "b") await Promise.resolve();
        const value = await step.run(key, () => key);
        released.push(value);
      })));
    const { POST } = serve({ client, functions: [fn] });
    const ops = await (await POST(post(event))).json();
    const a = ops.find((op: any) => op.id === "a").data;
    const res = await POST(post(event, { a: { data: a }, b: { data: a } }));
    expect(res.status).toBe(400);
    await Bun.sleep(10);
    expect(released).toEqual([]);
  }
});

test("a completed short sleep can deliver a reminder before a parallel long sleep", async () => {
  for (const encrypted of [true, false]) {
    const sent: any[] = [];
    const client = new Inngest({
      id: "app", isDev: true,
      middleware: encrypted ? [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })] : [],
      fetch: async (_, init) => {
        const [event] = JSON.parse(String(init?.body));
        sent.push(event);
        return Response.json({ ids: [event.id] });
      },
    });
    await client.send({ name: "start", data: {}, id: "start" });
    const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
      Promise.all([
        (async () => {
          await step.sleep("short", "1m");
          await step.run("getData", () => 1);
          await step.sendEvent("reminder", { name: "reminder", id: "reminder", data: {} });
        })(),
        step.sleep("long", "7d"),
      ]));
    const { POST } = serve({ client, functions: [fn] });
    const steps: Record<string, any> = {};
    for (const id of ["short", "getData", "reminder", "long"]) {
      const ops = await (await POST(post(sent[0], steps))).json();
      expect(ops.map((op: any) => op.id)).toEqual([id]);
      steps[id] = { data: ops[0].data ?? null };
    }
    expect(sent.map(e => e.name)).toEqual(["start", "reminder"]);
  }
});

test("caught child failures resume in control order before repeated step IDs", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const calls: string[] = [];
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => {
    const effect = (key: string) => step.run("dup", () => { calls.push(key); return key; });
    const child = (key: string) => step.invoke("child", { function: key }).catch(error => error.message);
    return Promise.all([
      (async () => [await effect("a1"), await child("A"), await effect("a2")])(),
      (async () => [await child("B"), await effect("b1"), await effect("b2")])(),
      step.waitForEvent("wait", { event: "done", timeout: "1m" }),
    ]);
  });
  const { POST } = serve({ client, functions: [fn] });
  const steps: Record<string, unknown> = {};
  for (let turn = 0; turn < 12; turn++) {
    const res = await POST(post({ name: "start", data: {} }, steps));
    const output = await res.json();
    if (res.status === 200) {
      expect(output).toEqual([["a1", "A", "a2"], ["B", "b1", "b2"], null]);
      expect(calls.sort()).toEqual(["a1", "a2", "b1", "b2"]);
      return;
    }
    expect(res.status).toBe(206);
    for (const op of output) {
      steps[op.id] = op.op === "InvokeFunction"
        ? { error: { name: "Error", message: op.opts.function_id } }
        : { data: op.data ?? null };
    }
  }
  throw new Error("Child failures did not settle");
});

test("malformed plaintext replay aborts before catch blocks, sibling writes or controls", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let effects = 0;
  let caught = 0;
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step, event }) => {
    const read = () => {
      switch (event.data) {
        case "send": return step.sendEvent("a", { name: "done", data: {} });
        case "wait": return step.waitForEvent("a", { event: "done", timeout: "1h" });
        case "sleep": return step.sleep("a", 1);
        case "until": return step.sleepUntil("a", 0);
        case "invoke": return step.invoke("a", { function: "child" });
        default: return step.run("a", () => 1);
      }
    };
    return Promise.all([
      step.run("effect", () => ++effects),
      step.sleep("control", "7d"),
      read().catch(() => ++caught),
    ]);
  });
  const { POST } = serve({ client, functions: [fn] });
  for (const data of ["run", "send", "wait", "sleep", "until", "invoke"]) {
    const a = data === "sleep" || data === "until" ? { data: "not null" } : "legacy";
    const res = await POST(post({ name: "start", data }, { a }));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  }
  expect((await POST(post({ name: "start" }, []))).status).toBe(400);
  expect(effects).toBe(0);
  expect(caught).toBe(0);
});

test("ready reminders excluded from the current wave run before a blocking sleep", async () => {
  for (const encrypted of [true, false]) {
    let event: any;
    const client = new Inngest({
      id: "app", isDev: true,
      middleware: encrypted ? [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })] : [],
      fetch: async (_, init) => {
        [event] = JSON.parse(String(init?.body));
        return Response.json({ ids: [event.id] });
      },
    });
    await client.send({ name: "start", data: {}, id: "start" });
    const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
      Promise.all([
        step.sleep("short", "1m").then(() => step.run("reminder", () => 1)),
        step.run("prep", () => 2).then(() => step.run("other", () => 3)),
        step.sleep("long", "7d"),
      ]));
    const { POST } = serve({ client, functions: [fn] });
    const steps: Record<string, any> = {};
    for (const expected of [["prep"], ["other"], ["short"], ["reminder"], ["long"]]) {
      const ops = await (await POST(post(event, steps))).json();
      expect(ops.map((op: any) => op.id).sort()).toEqual(expected);
      for (const op of ops) steps[op.id] = { data: op.data ?? null };
    }
  }
});

test("malformed envelopes abort before staggered branches enter the handler", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let calls = 0;
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => {
    calls++;
    return Promise.all([
      step.run("write", () => ++calls),
      (async () => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
        return step.run("bad", () => 1);
      })(),
    ]);
  });
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "start" }, { bad: 42 }));
  expect(res.status).toBe(400);
  expect(calls).toBe(0);
});

test("standalone tools reject malformed entries directly", async () => {
  const step = createStepTools({
    appId: "app", memoizedSteps: { a: 42, b: { data: 1 } }, sendEvents: async () => ({ ids: [] }),
  });
  await expect(step.run("a", () => 1)).rejects.toBeInstanceOf(NonRetriableError);
  await expect(step.sleep("b", 1)).rejects.toBeInstanceOf(NonRetriableError);
});

test("TestEngine dispatches matching failure events like HTTP", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({
    id: "task",
    onFailure: async ({ error }) => [error instanceof Error, error.name, error.message, error.stack],
  }, { event: "start" }, async () => "normal");
  const event = { name: "inngest/function.failed", data: {
    function_id: fn.id(client.id), error: { name: "Failure", message: "broken", stack: "trace" },
  } };
  const expected = await (await serve({ client, functions: [fn] }).POST(post(event))).json();
  expect(expected).toEqual([true, "Failure", "broken", "trace"]);
  expect((await new TestEngine({ function: fn, events: event }).execute()).result).toEqual(expected);
});

test("failed handlers cancel queued writes before asynchronous afterExecution hooks", async () => {
  let writes = 0;
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "slow", init: () => ({ onFunctionRun: () => ({
      afterExecution: async () => { await Bun.sleep(20); },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
    Promise.all([
      step.invoke("child", { function: "child" }),
      step.run("charge", () => ++writes),
    ]));
  const steps = { child: { error: { name: "Error", message: "child failed" } } };
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "start" }, steps));
  expect(res.status).toBe(500);
  expect(writes).toBe(0);
});

test("invalid event batches fail without retry before middleware or handler execution", async () => {
  let calls = 0;
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "observe", init: () => {
      calls++;
      return {};
    } }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async () => ++calls);
  const { POST } = serve({ client, functions: [fn] });
  for (const events of ["bad", null, { length: 1 }, [null], [{ name: 42 }]]) {
    const res = await POST(new Request("http://localhost/?fnId=task", {
      method: "POST", body: JSON.stringify({ event: { name: "start" }, events }),
    }));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  }
  expect(calls).toBe(0);
});

test("non-stringifiable thrown values settle HTTP steps and handler failures", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fail = () => { throw { message: "provider error", toString: "no" }; };
  const fn = client.createFunction({ id: "task" }, { event: "start" },
    async ({ step, event }) => event.data ? step.run("call", fail) : fail());
  const { POST } = serve({ client, functions: [fn] });
  for (const data of [true, false]) {
    const res = await POST(post({ name: "start", data }));
    expect(res.status).toBe(data ? 206 : 500);
    const body = await res.json();
    expect((data ? body[0].error : body).message).toBe("provider error");
  }
});

test("standalone tools remain usable after fresh callbacks and sends", async () => {
  const step = createStepTools({
    appId: "app", memoizedSteps: { a: { data: 2 }, b: 42 }, sendEvents: async () => ({ ids: ["id"] }),
  });
  expect(await step.run("fresh", () => 1)).toBe(1);
  expect(await step.run("a", () => 0)).toBe(2);
  await expect(step.run("b", () => 0)).rejects.toBeInstanceOf(NonRetriableError);
  expect(await step.sendEvent("send", { name: "done", data: {} })).toEqual({ ids: ["id"] });
  expect(await step.run("again", () => 3)).toBe(3);
});

test("TestEngine rejects empty or malformed fixtures before initialization", async () => {
  let calls = 0;
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "observe", init: () => { calls++; return {}; } }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async () => ++calls);
  for (const events of [[], Array(1), [null], [{ name: "start" }, {}], null]) {
    const result = await new TestEngine({ function: fn, events: events as any }).execute();
    expect(result.error).toBeInstanceOf(NonRetriableError);
  }
  for (const steps of [[], "bad", null, new Map(), new Date(), { bad: 42 }, { a: { data: undefined } }, { a: { data: 1n } }]) {
    const result = await new TestEngine({ function: fn, steps: steps as any }).execute();
    expect(result.error).toBeInstanceOf(NonRetriableError);
    expect(result.turns).toBe(0);
  }
  expect(calls).toBe(0);
});

test.each([true, false])("TestEngine settles with frozen timers and MessageChannel available=%s", async (hasChannel) => {
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
    const value = await step.run("load", () => 42);
    await step.sleep("delay", "7d");
    return value;
  });
  const { setTimeout, queueMicrotask, MessageChannel } = globalThis;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    Object.assign(globalThis, {
      setTimeout: () => 0, queueMicrotask: () => {},
      MessageChannel: hasChannel ? MessageChannel : undefined,
    });
    const result = await Promise.race([
      new TestEngine({ function: fn }).execute(),
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("Replay waited on fake timers")), 500);
      }),
    ]);
    expect(result.result).toBe(42);
    expect(result.sleeps).toHaveLength(1);
  } finally {
    Object.assign(globalThis, { setTimeout, queueMicrotask, MessageChannel });
    clearTimeout(watchdog);
  }
});

test("completed controls reached through replay drain before an unrelated long sleep", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step, event }) =>
    Promise.all([
      (async () => {
        if (event.data) await step.sleep("prep", "1m");
        else await step.run("prep", () => 1);
        await step.sleep("short", "1m");
        return step.run("reminder", () => "sent");
      })(),
      step.sleep("long", "7d"),
    ]));
  const { POST } = serve({ client, functions: [fn] });
  for (const data of [false, true]) {
    const steps = { prep: { data: data ? null : 1 }, short: { data: null } };
    const res = await POST(post({ name: "start", data }, steps));
    expect((await res.json()).map((op: any) => op.id)).toEqual(["reminder"]);
  }
});

test("failure notifications have a separate two-attempt budget", async () => {
  const client = new Inngest({ id: "app" });
  for (const retries of [0, 5] as const) {
    const attempts: number[] = [];
    const fn = client.createFunction({
      id: "task", retries,
      onFailure: async ({ attempt }) => {
        attempts.push(attempt);
        if (!attempt || retries) throw new Error("retry");
        return "recovered";
      },
    }, { event: "start" }, async () => "normal");
    const result = await new TestEngine({ function: fn, events: {
      name: "inngest/function.failed", data: { function_id: fn.id(client.id) },
    } }).execute();
    expect(attempts).toEqual([0, 1]);
    if (retries) expect(result.error?.message).toBe("retry");
    else expect(result.result).toBe("recovered");
  }
});

test("terminal parallel failures take priority regardless of settlement order", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => Promise.all([
    step.run("transient", () => { throw new RetryAfterError("network", "1m"); }),
    step.run("fatal", async () => { await Bun.sleep(5); throw new NonRetriableError("invalid"); }),
    step.run("second", () => { throw new NonRetriableError("second"); }),
  ]));
  const result = await new TestEngine({ function: fn }).execute();
  expect(result.error?.message).toBe("invalid");
  expect(result.turns).toBe(2);
  const response = await serve({ client, functions: [fn] }).POST(post({ name: "start" }));
  expect(response.headers.get("x-inngest-no-retry")).toBeNull();
  expect(response.headers.get("retry-after")).toBe("60");
  expect((await response.json()).map((op: any) => [op.id, !!op.replayError])).toEqual([["transient", false], ["fatal", true], ["second", true]]);
});

test("an uncaught replay error is terminal even after a sibling write starts", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task", retries: 2 }, { event: "go" }, ({ step }) => {
    let written!: () => void;
    const signal = new Promise<void>(resolve => { written = resolve; });
    const error = step.run("failed", () => 0).catch(e => e);
    return Promise.all([
      step.run("write", async () => { written(); await Bun.sleep(20); return 42; }),
      signal.then(async () => { throw await error; }),
    ]);
  });
  const steps = { failed: { error: { name: "Error", message: "outage", __veinAttempt: 2 } } };
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }, steps));
  expect(res.status).toBe(206);
  expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  const ops = await res.json();
  expect(ops[0].error.failedStepIds).toEqual(["failed"]);
  expect(ops[1].data).toBe(42);
});

test("a successful sibling retry leaves a fresh budget for recovery", async () => {
  const client = new Inngest({ id: "app" });
  const calls = { fatal: 0, transient: 0, fallback: 0 };
  const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, async ({ step }) => {
    const results = await Promise.allSettled([
      step.run("fatal", () => { calls.fatal++; throw new NonRetriableError("stop"); }),
      step.run("transient", () => {
        if (++calls.transient === 1) throw new Error("retry");
        return 42;
      }),
    ]);
    if (results[0].status !== "rejected" || results[1].status !== "fulfilled") throw new Error("wrong settlement");
    return step.run("fallback", () => {
      if (++calls.fallback === 1) throw new Error("retry");
      return "recovered";
    });
  });
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toBe("recovered");
  expect(calls).toEqual({ fatal: 1, transient: 2, fallback: 2 });
});

test("TestEngine snapshots wait and invoke mocks before initialization and writes", async () => {
  let calls = 0;
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "observe", init: () => { calls++; return {}; } }),
  ] });
  const mocks = { invokeMocks: { child: { value: 1 } }, waitForEventMocks: { wait: { name: "go", data: 2 } } };
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
    await step.run("write", () => {
      calls++;
      mocks.invokeMocks.child.value++;
      mocks.waitForEventMocks.wait.data++;
    });
    const child = await step.invoke("child", { function: "child" });
    const event = await step.waitForEvent("wait", { event: "go", timeout: "1m" });
    return [child, event?.data];
  });
  for (const invalid of [{ invokeMocks: { child: 1n } }, { waitForEventMocks: { wait: { name: "go", data: 1n } } }]) {
    const out = await new TestEngine({ function: fn, ...invalid }).execute();
    expect(out.error).toBeInstanceOf(NonRetriableError);
    expect(calls).toBe(0);
  }
  expect((await new TestEngine({ function: fn, ...mocks }).execute()).result).toEqual([{ value: 1 }, 2]);
});

test("queued callbacks and sends preserve each caller's async context across replay", async () => {
  const tenant = new AsyncLocalStorage<string>();
  const sent: string[] = [];
  const client = new Inngest({ id: "app", isDev: true, fetch: async (_, init) => {
    const [event] = JSON.parse(String(init?.body));
    sent.push(event.name + ":" + tenant.getStore());
    return Response.json({ ids: [event.id] });
  } });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
    await step.sleep("before", 1);
    return Promise.all(["A", "B"].map(key => tenant.run(key, async () => {
      const value = await step.run("load-" + key, async () => {
        await Promise.resolve();
        return tenant.getStore();
      });
      await step.sendEvent("emit-" + key, { name: key, id: key, data: {} });
      return value;
    })));
  });
  const { POST } = serve({ client, functions: [fn] });
  const steps: Record<string, any> = { before: { data: null } };
  for (let i = 0; i < 2; i++) {
    const res = await POST(post({ name: "start" }, steps));
    expect(res.status).toBe(206);
    for (const op of await res.json()) steps[op.id] = { data: op.data };
  }
  expect(await (await POST(post({ name: "start" }, steps))).json()).toEqual(["A", "B"]);
  expect(sent.sort()).toEqual(["A:A", "B:B"]);
});

test("void child invoke mocks replay as null", async () => {
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
    step.invoke("child", { function: "child" }));
  const out = await new TestEngine({ function: fn, invokeMocks: { child: undefined } }).execute();
  expect(out.error).toBeUndefined();
  expect(out.result).toBeNull();
});

test("cleanup errors cannot discard committed writes or terminal failures", async () => {
  const logged: string[] = [];
  let writes = 0;
  const client = new Inngest({
    id: "app", isDev: true, logger: { ...console, error: (msg: string) => logged.push(msg) },
    middleware: [new InngestMiddleware({ name: "broken-cleanup", init: () => ({
      onFunctionRun: () => ({
        afterExecution: async () => { throw new Error("after"); },
        beforeResponse: () => { throw new Error("response"); },
      }),
    }) })],
  });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => Promise.all([
    step.run("write", () => ++writes),
    step.run("terminal", () => { throw new NonRetriableError("stop"); }),
  ]));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "start" }));
  expect(res.status).toBe(206);
  expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  expect((await res.json()).map((op: any) => op.id)).toEqual(["terminal", "write"]);
  expect(logged).toHaveLength(2);
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.turns).toBe(2);
  expect(out.steps.write).toEqual({ data: 2 });
  expect(out.error?.message).toBe("stop");
  expect(writes).toBe(2);
});

test("durable I/O snapshots reused event data, URLs, headers and bodies at registration", async () => {
  const received: string[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    received.push([new URL(request.url).pathname, request.headers.get("x-value"), await request.text()].join(":"));
    return new Response("ok");
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
      const payload = { name: "emit", data: { n: 0 } };
      const headers = new Headers();
      const url = new URL(server.url);
      const body = new Uint8Array(1);
      const tasks = [];
      for (let n = 0; n < 3; n++) {
        payload.data.n = n;
        url.pathname = "/" + n;
        headers.set("x-value", String(n));
        body[0] = 48 + n;
        tasks.push(step.sendEvent("emit", payload), step.fetch(url, { method: "POST", headers, body }));
      }
      await Promise.all(tasks);
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.error).toBeUndefined();
    expect(out.sentEvents.map(e => e.data.n).sort()).toEqual([0, 1, 2]);
    expect(received.sort()).toEqual(["/0:0:0", "/1:1:1", "/2:2:2"]);
  } finally { server.stop(true); }
});

test("sendEvent and invoke keep JSON serialization and capture mutable payloads", async () => {
  class Money {
    #amount = 5;
    toJSON() { return "USD " + this.#amount; }
  }
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
    await step.sendEvent("send", { name: "done", data: {
      amount: new Money(), url: new URL("https://example.org/path"), ignored() {},
      nested: new Proxy({ key: 1 }, {}),
    } });
    const data = { n: 0 };
    const user = { id: "" };
    const calls = [];
    for (let n = 0; n < 3; n++) {
      data.n = n;
      user.id = String(n);
      calls.push(step.invoke("child-" + n, { function: "child", data, user }));
    }
    await Promise.all(calls);
  });
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error).toBeUndefined();
  expect(out.sentEvents[0].data).toEqual({ amount: "USD 5", url: "https://example.org/path", nested: { key: 1 } });
  expect(out.opcodes.filter(op => op.op === "InvokeFunction").map(op => op.opts?.payload))
    .toEqual([0, 1, 2].map(n => ({ returnFinishedEvent: true, data: { n }, user: { id: String(n) } })));
});

test("durable fetch keeps Bun proxy routing with captured headers and body", async () => {
  const requests: string[] = [];
  const proxy = Bun.serve({ port: 0, async fetch(req) {
    requests.push([req.method, req.headers.get("x-value"), await req.text()].join(":"));
    return new Response("proxied");
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task", retries: 0 }, { event: "start" }, async ({ step }) => {
      let route = proxy.url.href;
      class Options {
        get proxy() { return route; }
        get method() { return "POST"; }
        get body() { return "payload"; }
        headers = { "x-value": "original" };
      }
      const init = new Options();
      const response = step.fetch("http://example.invalid/path", init);
      init.headers["x-value"] = "changed";
      route = "";
      return (await response).text();
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.result).toBe("proxied");
    expect(requests).toEqual(["POST:original:payload"]);
  } finally { proxy.stop(true); }
});

test("direct and durable sends preserve redaction and capture reused data", async () => {
  class Account {
    id = 42;
    internal = "private field";
    toJSON() { return { id: this.id }; }
  }
  const sent: any[] = [];
  const client = new Inngest({ id: "app", fetch: async (_, init) => {
    const events = JSON.parse(String(init?.body));
    sent.push(...events);
    return Response.json({ ids: events.map((e: any) => e.id ?? crypto.randomUUID()) });
  } });
  const hidden = Object.defineProperties({ internal: "private field" }, {
    redact: { value: true },
    toJSON: { value() { return this.redact ? "redacted" : this.internal; } },
  });
  const event = { name: "send", data: { account: new Account(), hidden, nested: { n: 0 } } };
  const sends = [];
  for (let i = 0; i < 3; i++) {
    event.data.nested.n = i;
    sends.push(client.send(event));
  }
  await Promise.all(sends);
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => step.sendEvent("emit", event));
  const result = await new TestEngine({ function: fn }).execute();
  expect(sent.map(e => e.data.nested.n).sort()).toEqual([0, 1, 2]);
  expect(result.sentEvents).toHaveLength(1);
  for (const e of [...sent, ...result.sentEvents]) {
    expect(e.data.account).toEqual({ id: 42 });
    expect(e.data.hidden).toBe("redacted");
  }
});

test("AI callbacks and explicit step arguments retain their registration values", async () => {
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => {
    const args = { nested: { n: 0 } };
    const options = { run: () => -1 };
    const tasks = [];
    for (let i = 0; i < 3; i++) {
      args.nested.n = i;
      options.run = () => i;
      tasks.push(step.ai.wrap("wrapped", arg => arg.nested.n, args),
        step.ai.infer("infer", options), step.run("run", arg => arg.nested.n, args));
    }
    return Promise.all(tasks);
  });
  const result = await new TestEngine({ function: fn }).execute();
  expect(result.result).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2]);
});

test("event serializers run before encryption and cannot replace ciphertext", async () => {
  const sent: any[] = [];
  const client = new Inngest({
    id: "app", isDev: true,
    middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) }),
      new InngestMiddleware({ name: "serializer", init: () => ({ onSendEvent: () => ({
        transformInput: ({ payloads }) => ({ payloads: payloads.map(p => ({
          ...p, toJSON: () => ({ name: p.name, id: p.id, data: p.data }),
        })) }),
      }) }) })],
    fetch: async (_, init) => {
      const [wire] = JSON.parse(String(init?.body));
      sent.push(wire);
      return Response.json({ ids: [wire.id] });
    },
  });
  const event = { name: "start", data: { secret: "private" }, toJSON() {
    return { name: "start", data: { secret: "private" } };
  } };
  await client.send(event);
  const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ event: received, step }) => {
    await step.sendEvent("emit", event);
    return received.data;
  });
  const { POST } = serve({ client, functions: [fn] });
  const res = await POST(post(sent[0]));
  expect(res.status).toBe(206);
  expect(sent).toHaveLength(2);
  for (const wire of sent) {
    expect(wire.data.__vein_enc_v1).toBe(true);
    expect(JSON.stringify(wire)).not.toContain("private");
  }
  const [op] = await res.json();
  expect(await (await POST(post(sent[0], { emit: { data: op.data } }))).json()).toEqual({ secret: "private" });
});

test("AI arguments retain symbol brands, hidden state and lazy accessors", async () => {
  const brand = Symbol("schema");
  let reads = 0;
  const schema = Object.defineProperties({ [brand]: true, nested: { n: 1 } }, {
    hidden: { value: "kept" },
    lazy: { get() { reads++; return this.hidden; } },
  });
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) => {
    const result = step.ai.wrap("generate", ({ schema }) =>
      [schema[brand], schema.hidden, reads, schema.lazy, schema.nested.n], { schema });
    schema.nested.n = 2;
    return result;
  });
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toEqual([true, "kept", 0, "kept", 1]);
  expect(reads).toBe(1);
});

test("durable fetch preserves an incoming Request passed as init", async () => {
  const server = Bun.serve({ port: 0, async fetch(req) {
    return Response.json([req.method, req.headers.get("x-a"), await req.text()]);
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task" }, { event: "start" }, async ({ step }) => {
      const incoming = new Request("https://example.invalid/", {
        method: "POST", headers: { "x-a": "1" }, body: "payload",
      });
      return (await step.fetch(server.url, incoming)).json();
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.error).toBeUndefined();
    expect(out.result).toEqual(["POST", "1", "payload"]);
  } finally { server.stop(true); }
});

test("event-level redaction and date subclasses survive direct and durable sends", async () => {
  class OffsetDate extends Date {
    override toISOString() { return "2024-01-01T08:00:00.000+08:00"; }
  }
  class Redacted {
    name = "done";
    data = { value: "secret" };
    toJSON() { return { name: this.name, data: { value: "safe", date: new OffsetDate(0) } }; }
  }
  const sent: any[] = [];
  const client = new Inngest({ id: "app", fetch: async (_, init) => {
    sent.push(...JSON.parse(String(init?.body)));
    return Response.json({ ids: ["id"] });
  } });
  await client.send(new Redacted());
  const fn = client.createFunction({ id: "task" }, { event: "start" }, ({ step }) =>
    step.sendEvent("send", new Redacted()));
  const out = await new TestEngine({ function: fn }).execute();
  expect([sent[0].data, out.sentEvents[0].data]).toEqual(
    Array(2).fill({ value: "safe", date: "2024-01-01T08:00:00.000+08:00" }));
});

test("durable fetch captures separate proxy headers per request", async () => {
  const proxy = Bun.serve({ port: 0, fetch(req) {
    return new Response(req.headers.get("proxy-authorization"));
  } });
  try {
    const client = new Inngest({ id: "app" });
    const fn = client.createFunction({ id: "task", retries: 0 }, { event: "start" }, ({ step }) => {
      const headers = new Headers();
      const init = { method: "GET", proxy: { url: proxy.url.href, headers } };
      return Promise.all([0, 1, 2].map(n => {
        headers.set("proxy-authorization", "Bearer " + n);
        return step.fetch("http://example.invalid/path", init).then(r => r.text());
      }));
    });
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.result).toEqual(["Bearer 0", "Bearer 1", "Bearer 2"]);
  } finally { proxy.stop(true); }
});

test("inference prepares options only on fresh execution", async () => {
  const client = new Inngest({ id: "app" });
  let reads = 0;
  const fn = client.createFunction({ id: "task", retries: 0 }, { event: "start" }, ({ step }) =>
    step.ai.infer("infer", new Proxy({ value: 42, run() { return this.value; } }, {
      get(target, key, receiver) {
        if (key === "run" && ++reads > 1) throw new Error("prepared on replay");
        return Reflect.get(target, key, receiver);
      },
    })));
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toBe(42);
  expect(reads).toBe(1);
});

test("callbacks retain array subclasses and lazy proxy models", async () => {
  class Amounts extends Array<number> {
    total() { return this.reduce((a, b) => a + b, 0); }
  }
  const amounts = Amounts.from([1, 2]);
  const model = new Proxy({} as { gen(): string }, {
    get: (_, key) => key === "gen" ? () => "ok" : undefined,
  });
  const client = new Inngest({ id: "app" });
  const fn = client.createFunction({ id: "task", retries: 0 }, { event: "start" }, ({ step }) =>
    Promise.all([
      step.run("sum", list => list.total(), amounts),
      step.run("proxy", p => p.gen(), model),
      step.ai.wrap("wrapped", opts => opts.model.gen(), { model }),
      step.ai.infer("infer", { model, run() { return this.model.gen(); } }),
    ]));
  const result = await new TestEngine({ function: fn }).execute();
  expect(result.result).toEqual([3, "ok", "ok", "ok"]);
});

test("child payload serialization uses original proxy receivers", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const value = new Proxy({ id: 42, internal: "private" }, {
    get(target, key) {
      return key === "toJSON" ? () => ({ id: target.id }) : Reflect.get(target, key);
    },
  });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    step.invoke("child", { function: "child", data: value, user: value }));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(res.status).toBe(206);
  expect((await res.json())[0].opts.payload).toEqual({ returnFinishedEvent: true, data: { id: 42 }, user: { id: 42 } });
});

test("replacing a durable fetch body leaves the original request reusable", async () => {
  const server = Bun.serve({ port: 0, async fetch(req) { return new Response(await req.text()); } });
  try {
    const client = new Inngest({ id: "app" });
    const request = new Request(server.url, { method: "POST", body: "original" });
    const fn = client.createFunction({ id: "task", retries: 0 }, { event: "go" }, ({ step }) =>
      Promise.all(["a", "b"].map(body => step.fetch(request, { body }).then(r => r.text()))));
    expect((await new TestEngine({ function: fn }).execute()).result).toEqual(["a", "b"]);
    expect(await request.text()).toBe("original");
  } finally { server.stop(true); }
});

test("encrypted events distinguish serialized null from absent data", async () => {
  const sent: any[] = [];
  const client = new Inngest({ id: "app", isDev: true,
    middleware: [encryptionMiddleware({ key: crypto.getRandomValues(new Uint8Array(32)) })],
    fetch: async (_, init) => {
      const events = JSON.parse(String(init?.body));
      sent.push(...events);
      return Response.json({ ids: events.map((e: any) => e.id) });
    },
  });
  await client.send([{ name: "go", data: { toJSON: () => null } }, { name: "go" }]);
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ event }) => [event.data]);
  const { POST } = serve({ client, functions: [fn] });
  expect(await (await POST(post(sent[0]))).json()).toEqual([null]);
  expect(await (await POST(post(sent[1]))).json()).toEqual([{}]);
});

test("omitted top-level JSON results become null in steps and HTTP responses", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  for (const value of [undefined, Symbol("test"), () => 1, { toJSON: () => undefined }]) {
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
      const result = await step.run("empty", () => value);
      if (result !== null) throw new Error("expected null replay");
      return value;
    });
    const { POST } = serve({ client, functions: [fn] });
    const first = await POST(post({ name: "go" }));
    expect(first.status).toBe(206);
    const [op] = await first.json();
    expect(op.op).toBe("StepRun");
    expect(op.data).toBeNull();
    const final = await POST(post({ name: "go" }, { empty: { data: op.data } }));
    expect(final.status).toBe(200);
    expect(await final.text()).toBe("null");
  }
});

test("child invocations distinguish explicit null from missing data", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  for (const data of [null, undefined]) {
    const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
      step.invoke("child", { function: "child", data }));
    const response = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
    expect(response.status).toBe(206);
    expect((await response.json())[0].opts.payload.data).toEqual(data === undefined ? {} : null);
  }
});

test("TestEngine treats child mocks and final values as top-level JSON results", async () => {
  const client = new Inngest({ id: "app" });
  for (const value of [undefined, Symbol("test"), () => 1, { toJSON: () => undefined }]) {
    const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
      const child = await step.invoke("child", { function: "child" });
      if (child !== null) throw new Error("expected null child result");
      return value;
    });
    const out = await new TestEngine({ function: fn, invokeMocks: { child: value } }).execute();
    expect(out.error).toBeUndefined();
    expect(out.result).toBeNull();
  }
});

test("failed final JSON serialization produces a structured HTTP and TestEngine error", async () => {
  const cyclic: any = {};
  cyclic.self = cyclic;
  for (const value of [1n, cyclic, { toJSON() { throw new Error("serializer failed"); } }]) {
    const client = new Inngest({ id: "app", isDev: true });
    const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, () => value);
    const response = await serve({ client, functions: [fn], streaming: "force" }).POST(post({ name: "go" }));
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    const payload = await response.json();
    expect(payload.message).toBeTruthy();
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.error?.message).toBe(payload.message);
    expect(out.turns).toBe(2);
  }
});

test("middleware output serializers retain terminal error classification", async () => {
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "output", init: () => ({ onFunctionRun: () => ({
      transformOutput: () => ({ result: { data: { toJSON() { throw new NonRetriableError("terminal"); } } } }),
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, () => 1);
  const response = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(response.status).toBe(400);
  expect(response.headers.get("x-inngest-no-retry")).toBe("true");
  expect((await response.json()).message).toBe("terminal");
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error?.message).toBe("terminal");
  expect(out.turns).toBe(1);
});

test("duration normalization and deadline validation match across HTTP and TestEngine", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const deadline = new Date("2031-02-03T04:05:06.789Z");
  const task = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
    await step.invoke("child", { function: "child", timeout: "0.5s" });
    await step.sleep("delay", "1m0.25s");
    await step.waitForEvent("event", { event: "done", timeout: deadline });
  });
  const result = await new TestEngine({ function: task }).execute();
  expect(result.opcodes.map(op => op.opts?.timeout ?? op.opts?.duration))
    .toEqual(["500ms", "60250ms", deadline.toISOString()]);
  const { POST } = serve({ client, functions: [task] });
  const steps: Record<string, unknown> = {};
  for (const op of result.opcodes) {
    const response = await POST(post({ name: "go" }, steps));
    expect(response.status).toBe(206);
    expect((await response.json())[0].opts).toEqual(op.opts);
    steps[op.id] = { data: null };
  }
  for (const timeout of ["bogus", "1.2.3s", Infinity, new Date(NaN)]) {
    const invalid = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
      step.waitForEvent("wait", { event: "done", timeout }));
    const response = await serve({ client, functions: [invalid] }).POST(post({ name: "go" }));
    expect(response.status).toBe(400);
    expect((await new TestEngine({ function: invalid }).execute()).error).toBeInstanceOf(NonRetriableError);
  }
});

test("finished and TestEngine see structured serializer failures on every attempt", async () => {
  const failure = { name: "UpstreamError", message: "bad", stack: "custom stack" };
  const observations: unknown[] = [];
  const client = new Inngest({ id: "app", isDev: true, middleware: [
    new InngestMiddleware({ name: "observe", init: () => ({ onFunctionRun: () => ({
      finished: ({ result }) => { observations.push(result.error); },
    }) }) }),
  ] });
  const task = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, () => ({
    toJSON() { throw failure; },
  }));
  const response = await serve({ client, functions: [task] }).POST(post({ name: "go" }));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual(failure);
  const out = await new TestEngine({ function: task }).execute();
  expect(out.error).toBeInstanceOf(Error);
  expect(out.error).toMatchObject(failure);
  expect(observations).toEqual([failure, failure, failure]);
});

test("handler rejection drains started writes and commits them before retry", async () => {
  for (const transport of ["HTTP", "TestEngine"]) {
    const calls: string[] = [];
    const client = new Inngest({ id: "app", isDev: true });
    const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, async ({ step, attempt }) => {
      let started!: () => void;
      const signal = new Promise<void>(resolve => { started = resolve; });
      const [fast, slow] = await Promise.all([
        step.run("fast", () => { calls.push("fast"); started(); return 1; }),
        step.run("slow", async () => { await Bun.sleep(20); calls.push("slow"); return 2; }),
        attempt === 0 ? signal.then(() => { throw new RetryAfterError("later", "2s"); }) : undefined,
      ]);
      return fast + slow;
    });
    if (transport === "HTTP") {
      const { POST } = serve({ client, functions: [fn] });
      const first = await POST(post({ name: "go" }));
      expect(first.status).toBe(206);
      expect(first.headers.get("retry-after")).toBe("2");
      const ops = await first.json();
      expect(ops.map((op: any) => op.op)).toEqual(["StepRun", "StepRun", "StepError"]);
      expect(ops[2].error.message).toBe("later");
      const steps = Object.fromEntries(ops.slice(0, 2).map((op: any) => [op.id, { data: op.data }]));
      const retry = await POST(new Request("http://localhost/?fnId=task", { method: "POST",
        body: JSON.stringify({ event: { name: "go" }, steps, ctx: { run_id: "run", attempt: 1 } }) }));
      expect(await retry.json()).toBe(3);
    } else {
      const out = await new TestEngine({ function: fn }).execute();
      expect(out.result).toBe(3);
      expect(out.turns).toBe(2);
    }
    expect(calls).toEqual(["fast", "slow"]);
  }
});

test("terminal handler errors take precedence over a started retryable step", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) => {
    let written!: () => void;
    const signal = new Promise<void>(resolve => { written = resolve; });
    return Promise.all([
      step.run("write", () => { written(); return 42; }),
      step.run("slow", async () => { await Bun.sleep(10); throw new RetryAfterError("later", "2s"); }),
      signal.then(() => { throw new NonRetriableError("stop"); }),
    ]);
  });
  const response = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(response.status).toBe(206);
  expect(response.headers.get("x-inngest-no-retry")).toBe("true");
  expect(response.headers.has("retry-after")).toBe(false);
  const ops = await response.json();
  expect(ops[0].error.message).toBe("stop");
  expect(ops.find((op: any) => op.id === "write").data).toBe(42);
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error?.name).toBe("NonRetriableError");
  expect(out.turns).toBe(1);
  expect(out.steps.write).toEqual({ data: 42 });
});

test("started writes survive returned and thrown middleware errors without exposing the handler error", async () => {
  for (const throws of [false, true]) {
    const seen: string[] = [];
    let writes = 0;
    const client = new Inngest({ id: "app", isDev: true, middleware: [
      new InngestMiddleware({ name: "redact", init: () => ({ onFunctionRun: () => ({
        transformOutput({ result }) {
          seen.push("transform:" + result.error.message);
          if (throws) throw new RetryAfterError("redacted", "3s");
          return { result: { error: new NonRetriableError("redacted") } };
        },
        finished({ result }) { seen.push("finished:" + result.error.message); },
      }) }) }),
    ] });
    const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, ({ step }) => {
      let started!: () => void;
      const signal = new Promise<void>(resolve => { started = resolve; });
      return Promise.all([
        step.run("write", async () => { started(); await Bun.sleep(10); writes++; return 42; }),
        signal.then(() => { throw new Error("secret-detail"); }),
      ]);
    });
    const response = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
    expect(response.status).toBe(206);
    expect(response.headers.get("x-inngest-no-retry")).toBe(throws ? null : "true");
    expect(response.headers.get("retry-after")).toBe(throws ? "3" : null);
    const ops = await response.json();
    expect(JSON.stringify(ops)).not.toContain("secret-detail");
    expect(ops.find((op: any) => op.op === "StepError").error.message).toBe("redacted");
    expect(ops.find((op: any) => op.id === "write").data).toBe(42);
    expect(seen).toEqual(["transform:secret-detail", "finished:redacted"]);
    seen.length = 0;
    const out = await new TestEngine({ function: fn, attempt: throws ? 1 : 0 }).execute();
    expect(out.error?.message).toBe("redacted");
    expect(out.steps.write).toEqual({ data: 42 });
    expect(out.turns).toBe(1);
    expect(seen).toEqual(["transform:secret-detail", "finished:redacted"]);
    expect(writes).toBe(2);
  }
});

test("a caught parallel rejection resumes only after started steps are committed", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
    let written!: () => void;
    const signal = new Promise<void>(resolve => { written = resolve; });
    try {
      await Promise.all([
        step.run("write", () => { written(); return 42; }),
        step.run("terminal", async () => { await Bun.sleep(10); throw new NonRetriableError("stop"); }),
        signal.then(() => { throw new Error("caught"); }),
      ]);
    } catch { return "fallback"; }
  });
  const response = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(response.status).toBe(206);
  expect(response.headers.get("x-inngest-no-retry")).toBe("true");
  const ops = await response.json();
  expect(ops[0].error.message).toBe("stop");
  expect(ops.find((op: any) => op.id === "write").data).toBe(42);
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toBe("fallback");
  expect(out.steps.write).toEqual({ data: 42 });
  expect(out.turns).toBe(2);
});

test("successful fallback waits for started writes to commit before final replay", async () => {
  let writes = 0;
  let finished = 0;
  const client = new Inngest({ id: "app", middleware: [
    new InngestMiddleware({ name: "observe", init: () => ({ onFunctionRun: () => ({
      finished() { finished++; },
    }) }) }),
  ] });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
    let started!: () => void;
    const signal = new Promise<void>(resolve => { started = resolve; });
    const write = step.run("write", async () => {
      started();
      await Bun.sleep(10);
      return ++writes;
    });
    try {
      await Promise.all([write, Promise.race([signal, write]).then(() => { throw new Error("caught"); })]);
    } catch { return "fallback"; }
  });
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.result).toBe("fallback");
  expect(out.steps.write).toEqual({ data: 1 });
  expect(out.turns).toBe(2);
  expect(writes).toBe(1);
  expect(finished).toBe(1);
});

test("malformed retry metadata cannot discard writes, terminal failures or completion hooks", async () => {
  for (const source of ["step", "middleware", "handler"]) {
    for (const throws of [false, true]) {
      const bad = Object.defineProperties(new Error("provider"), {
        name: { value: "RetryAfterError" },
        retryAfter: { get() { if (throws) throw Error("getter"); return { seconds: 60 }; } },
        noRetry: { get() { if (throws) throw Error("getter"); return false; } },
      });
      let finished = 0;
      let writes = 0;
      const client = new Inngest({ id: "app", isDev: true, middleware: [
        new InngestMiddleware({ name: "metadata", init: () => ({ onFunctionRun: () => ({
          transformOutput() { if (source === "middleware") throw bad; },
          finished() { finished++; },
        }) }) }),
      ] });
      const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, ({ step }) => {
        if (source === "handler") throw bad;
        let written!: () => void;
        const signal = new Promise<void>(resolve => { written = resolve; });
        return Promise.all([
          step.run("write", () => { written(); return ++writes; }),
          step.run("terminal", async () => { await Bun.sleep(10); throw new NonRetriableError("stop"); }),
          source === "step" ? step.run("bad", () => { throw bad; }) : signal.then(() => { throw Error("handler"); }),
        ]);
      });
      const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
      if (source === "handler") {
        expect(res.status).toBe(500);
        expect(res.headers.get("retry-after")).toBe("60");
        continue;
      }
      expect(res.status).toBe(206);
      expect(res.headers.get("x-inngest-no-retry")).toBe(source === "step" ? null : "true");
      expect(res.headers.has("retry-after")).toBe(source === "step");
      expect((await res.json()).find((op: any) => op.id === "terminal").error.message).toBe("stop");
      const out = await new TestEngine({ function: fn }).execute();
      expect(out.steps.write).toEqual({ data: 2 });
      expect(out.error?.message).toBe("stop");
      expect(out.turns).toBe(source === "step" ? 2 : 1);
      expect(writes).toBe(2);
      // One completion per failed delivery, plus the exhausted replay for step errors.
      expect(finished).toBe(source === "middleware" ? 2 : 3);
    }
  }
});

test("absolute retry deadlines account for sibling execution and cleanup before comparing relative delays", async () => {
  const now = Date.now;
  let clock = now();
  try {
    Date.now = () => clock;
    const client = new Inngest({ id: "app", isDev: true, middleware: [
      new InngestMiddleware({ name: "clock", init: () => ({ onFunctionRun: () => ({
        beforeResponse() { clock += 10000; },
      }) }) }),
    ] });
    for (const relative of [5, 45, 10]) {
      const deadline = new Date(clock + 120000);
      const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) => Promise.all([
        step.run("absolute", () => { throw new RetryAfterError("later", relative === 10 ? deadline.toUTCString() : deadline); }),
        step.run("relative", () => { throw new RetryAfterError("later", relative * 1000); }),
        step.run("slow", async () => { await Bun.sleep(5); clock += 80000; }),
      ]));
      const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
      expect(res.status).toBe(206);
      expect(res.headers.get("retry-after")).toBe(String(Math.max(30, relative)));
    }
  } finally { Date.now = now; }
});

test("revoked proxy rejections preserve started writes and terminal sibling failures", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const started of [false, true]) {
    let writes = 0;
    const fn = client.createFunction({ id: "task", retries: 1 }, { event: "go" }, ({ step }) => {
      if (!started) throw proxy;
      let written!: () => void;
      const signal = new Promise<void>(resolve => { written = resolve; });
      return Promise.all([
        step.run("write", () => { written(); return ++writes; }),
        step.run("terminal", async () => { await Bun.sleep(10); throw new NonRetriableError("stop"); }),
        signal.then(() => { throw proxy; }),
      ]);
    });
    const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
    expect(res.status).toBe(started ? 206 : 500);
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.error?.message).toBe(started ? "stop" : "Unknown error");
    if (started) {
      expect(res.headers.get("x-inngest-no-retry")).toBe("true");
      expect(out.steps.write).toEqual({ data: 2 });
      expect(writes).toBe(2);
    }
  }
});

test("changing error getters cannot corrupt a batch with a completed write", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task", retries: 0 }, { event: "go" }, ({ step }) =>
    Promise.all([
      step.run("write", () => 42),
      step.run("fail", () => {
        let names = 0, messages = 0, stacks = 0;
        throw {
          get name() { return names++ ? 1n : "ProviderError"; },
          get message() { return messages++ ? 1n : "Oops"; },
          get stack() { return stacks++ ? 1n : "trace"; },
        };
      }),
    ]));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(res.status).toBe(206);
  const ops = await res.json();
  expect(ops[0].data).toBe(42);
  expect(ops[1].error).toEqual({ name: "ProviderError", message: "Oops", stack: "trace", __veinAttempt: 0 });
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.steps.write).toEqual({ data: 42 });
  expect(out.error?.message).toBe("Oops");
});

test("blank step IDs fail before any parallel write starts", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let calls = 0;
  for (const id of ["", " \t", { id: " ", name: "named" }]) {
    const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
      Promise.all([step.run("valid", () => ++calls), step.run(id, () => ++calls)]));
    const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-inngest-no-retry")).toBe("true");
    const out = await new TestEngine({ function: fn }).execute();
    expect(out.error).toBeInstanceOf(NonRetriableError);
    expect(calls).toBe(0);
  }
});

test("HTTP asctime retry dates use GMT even without an explicit timezone", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, () => {
    throw new RetryAfterError("later", "Sun Nov  6 08:49:37 2044");
  });
  const target = Date.UTC(2044, 10, 6, 8, 49, 37);
  const before = Date.now();
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  const delay = Number(res.headers.get("retry-after"));
  expect(delay).toBeGreaterThanOrEqual(Math.ceil((target - Date.now()) / 1000));
  expect(delay).toBeLessThanOrEqual(Math.ceil((target - before) / 1000));
});

test("invalid wait and invoke targets fail before writes, pending controls or replay", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let calls = 0;
  for (const target of ["", "  ", { id: () => "" }, undefined]) {
    for (const kind of ["wait", "invoke"]) {
      const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
        Promise.all([
          step.run("write", () => ++calls),
          step.sleep("pending", "1h"),
          kind === "wait"
            ? step.waitForEvent("bad", { event: target as string, timeout: "1m" })
            : step.invoke("bad", { function: target }),
        ]));
      const { POST } = serve({ client, functions: [fn] });
      for (const steps of [{}, { bad: { data: null } }]) {
        const res = await POST(post({ name: "go" }, steps));
        expect(res.status).toBe(400);
        expect(res.headers.get("x-inngest-no-retry")).toBe("true");
        const out = await new TestEngine({ function: fn, steps }).execute();
        expect(out.error).toBeInstanceOf(NonRetriableError);
        expect(out.turns).toBe(1);
        expect(calls).toBe(0);
      }
    }
  }
});

test("invalid invocation timeouts fail before a pending sleep or parallel write", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let writes = 0;
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    Promise.all([
      step.run("write", () => ++writes),
      step.sleep("pending", "7d"),
      step.invoke("child", { function: "child", timeout: "oops" as any }),
    ]));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(res.status).toBe(400);
  expect(res.headers.get("x-inngest-no-retry")).toBe("true");
  const out = await new TestEngine({ function: fn }).execute();
  expect(out.error).toBeInstanceOf(NonRetriableError);
  expect(out.turns).toBe(1);
  expect(out.sleeps).toHaveLength(0);
  expect(writes).toBe(0);
});

test("invocation options and target method are read once before dispatch", async () => {
  const client = new Inngest({ id: "app", isDev: true });
  let targets = 0, methods = 0, orders = 0, users = 0, versions = 0, delays = 0;
  const target = {
    suffix: "child",
    get id() {
      methods++;
      return function(this: { suffix: string }, app: string) { return app + "-" + this.suffix; };
    },
  };
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
    step.invoke("child", {
      get function() { targets++; return target; },
      get data() { return { order: ++orders }; },
      get user() { return { id: ++users }; },
      get v() { return String(++versions); },
      get timeout() { return ++delays === 1 ? "15m" as const : "0s" as const; },
    }));
  const res = await serve({ client, functions: [fn] }).POST(post({ name: "go" }));
  expect(res.status).toBe(206);
  expect((await res.json())[0].opts).toEqual({
    function_id: "app-child", timeout: "15m", payload: { returnFinishedEvent: true, data: { order: 1 }, user: { id: 1 }, v: "1" },
  });
  expect([targets, methods, orders, users, versions, delays]).toEqual([1, 1, 1, 1, 1, 1]);
});

test("turn logs isolate parallel steps and bound redacted success and error headers", async () => {
  const logger = { debug() {}, warn() {}, info() {}, error() {} };
  const client = new Inngest({ id: "app", isDev: true, logger });
  const task = client.createFunction({ id: "task" }, { event: "go" }, async ({ event, logger, step }) => {
    if (event.data === 206) {
      await Promise.all(["a", "b"].map(id => step.run(id, async () => {
        await Bun.sleep(id === "a" ? 5 : 1);
        logger.debug(id);
      })));
    }
    logger.error("Authorization: Bearer hidden", { nested: { apiKey: "hidden" } });
    if (event.data === 500) throw new Error("failed");
    for (let i = 0; i < 200; i++) logger.info("x".repeat(5000));
    return "ok";
  });
  const handler = serve({ client, functions: [task] });
  for (const status of [200, 206, 500]) {
    const response = await handler.POST(post({ name: "go", data: status }));
    expect(response.status).toBe(status);
    const raw = response.headers.get("x-vein-logs")!;
    expect(raw.length).toBeLessThanOrEqual(6144);
    expect(raw).not.toContain("hidden");
    const logs = JSON.parse(raw);
    if (status === 206) {
      expect(logs.map((l: any) => [l.message, l.stepId]).sort()).toEqual([["a", "a"], ["b", "b"]]);
    } else {
      expect(logs[0]).toMatchObject({ stepId: null, level: "error", meta: { nested: { apiKey: "[REDACTED]" } } });
      if (status === 200) {
        expect(logs[1].message.length).toBe(4096);
        expect(response.headers.get("x-vein-logs-truncated")).toBe("true");
        expect(await response.json()).toBe("ok");
      }
    }
  }
});
