// Both SDKs run these same closures. Only registration and run inspection differ.
export function suite(
  sdk: any,
  getAsyncCtx: Function,
  baseUrl: string,
  eventKey: string,
) {
  const {
    Inngest,
    InngestMiddleware,
    NonRetriableError,
    RetryAfterError,
    StepError,
  } = sdk;
  const hooks: string[] = [],
    failures: unknown[] = [],
    retries: number[] = [];
  const middleware = ["a", "b"].map(
    (name) =>
      new InngestMiddleware({
        name,
        init() {
          hooks.push("init-" + name);
          return {
            onFunctionRun: ({ ctx }: any) =>
              ctx.event.name !== "check/middleware"
                ? {}
                : {
                    transformInput() {
                      hooks.push("in-" + name);
                    },
                    afterExecution() {
                      hooks.push("after-" + name);
                    },
                    transformOutput() {
                      hooks.push("out-" + name);
                    },
                  },
          };
        },
      }),
  );
  const client = new Inngest({
    id: "check",
    eventKey,
    baseUrl,
    isDev: true,
    middleware,
  });
  const pending = new Set(["single", "cancel", "child", "filter", "match"]);
  const functions: any[] = [];
  const counts: Record<string, number> = {};
  function add(
    id: string,
    handler: (ctx: any) => any,
    options = {},
    count = 1,
  ) {
    counts[id] = count;
    const fn = client.createFunction(
      { id, retries: 0, ...options },
      { event: "check/" + id },
      async (ctx: any) => {
        if (id !== "child" || ctx.event.data.key === "cancel")
          pending.delete(id);
        return handler(ctx);
      },
    );
    functions.push(fn);
    return fn;
  }
  for (const [id, value] of Object.entries({
    data: { data: 123 },
    error: { error: "none" },
    date: new Date("2000-01-01Z"),
    void: undefined,
    nested: [null, { items: [[false, 0, ""]] }],
  }))
    add(id, async ({ step }) => {
      const result = await step.run("value", () => value);
      return { result, type: typeof result, date: result instanceof Date };
    });
  let active = 0,
    peak = 0;
  add("parallel", async ({ step }) => {
    const result = await Promise.all(
      ["a", "b"].map((key) =>
        step.run(key, async () => {
          peak = Math.max(peak, ++active);
          await Bun.sleep(1000);
          active--;
          return key;
        }),
      ),
    );
    return { result, peak };
  });
  add("mixed", async ({ step }) =>
    Promise.all([step.sleep("pause", "1s"), step.run("work", () => 42)]),
  );
  for (const id of ["match", "filter", "timeout"])
    add(id, async ({ step }) => {
      const event = await step.waitForEvent("wait", {
        event: "reply/" + id,
        timeout: id === "timeout" ? "2s" : "12s",
        ...(id === "filter"
          ? { if: "async.data.ok == true" }
          : { match: "data.key" }),
      });
      return event?.data ?? null;
    });
  const shape = (e: any) => ({ name: e.name, message: e.message });
  const stop = { cancelOn: [{ event: "check/stop", match: "data.key" }] };
  const child = add(
    "child",
    async ({ step, event }) => {
      const { key } = event.data;
      if (key === "failure") throw new NonRetriableError("child failed");
      if (key === "cancel") await step.sleep("block", "20s");
      return "done";
    },
    stop,
    3,
  );
  for (const key of ["success", "failure", "cancel"])
    add("invoke-" + key, async ({ step }) => {
      try {
        const result = await step.invoke("call", {
          function: child,
          data: { key },
          timeout: "15s",
        });
        if (key !== "cancel") return result;
        return {
          name: result?.name,
          status: result?.data?._inngest?.status,
          fn: result?.data?.function_id,
          key: result?.data?.event?.data?.key,
        };
      } catch (e) {
        return { ...shape(e), caught: e instanceof StepError };
      }
    });
  add(
    "fatal",
    ({ attempt }) => {
      retries.push(attempt);
      throw new NonRetriableError("fatal");
    },
    {
      retries: 2,
      onFailure: async ({ error }: any) => {
        failures.push(shape(error));
        return "reported";
      },
    },
  );
  const attempts: number[] = [];
  add(
    "retry",
    ({ attempt }) => {
      attempts.push(attempt);
      if (!attempt) throw new RetryAfterError("later", "1s");
      return attempts;
    },
    { retries: 2 },
  );
  add("catch", async ({ step }) => {
    try {
      await step.run("bad", () => {
        throw new Error("broken");
      });
    } catch (e) {
      return { ...shape(e), caught: e instanceof StepError };
    }
    return "missed";
  });
  const calls = { terminal: 0, transient: 0, fallback: 0 };
  add(
    "siblings",
    async ({ step }) => {
      const results = await Promise.allSettled([
        step.run("terminal", () => {
          calls.terminal++;
          throw new NonRetriableError("stop");
        }),
        step.run("transient", () => {
          if (++calls.transient === 1) throw new RetryAfterError("later", "1s");
          return "ok";
        }),
      ]);
      await step.run("fallback", () => {
        if (++calls.fallback === 1) throw new RetryAfterError("later", "1s");
        return true;
      });
      return { calls, statuses: results.map((r) => r.status) };
    },
    { retries: 1 },
  );
  const recovery = { bad: 0, fallback: 0 };
  add(
    "recover",
    async ({ step }) => {
      try {
        await step.run("bad", () => {
          recovery.bad++;
          throw new RetryAfterError("broken", "1s");
        });
      } catch (e) {
        if (!(e instanceof StepError)) throw e;
        await step.run("fallback", () => {
          if (++recovery.fallback === 1)
            throw new RetryAfterError("later", "1s");
          return true;
        });
        return recovery;
      }
    },
    { retries: 1 },
  );
  const number = ({ event }: any) => event.data.n;
  add("debounce", number, { debounce: { period: "2s" } });
  add("batch", ({ events }) => events.map((e: any) => e.data.n).sort(), {
    batchEvents: { maxSize: 3, timeout: "5s" },
  });
  add(
    "single",
    async (ctx) => {
      await ctx.step.sleep("block", "3s");
      return number(ctx);
    },
    { singleton: { mode: "skip" } },
  );
  const starts: number[] = [];
  add(
    "throttle",
    (ctx) => {
      starts.push(Date.now());
      return number(ctx);
    },
    { throttle: { limit: 1, period: "2s", burst: 1 } },
    3,
  );
  add("rate", number, { rateLimit: { limit: 1, period: "1m" } });
  add(
    "cancel",
    async ({ step }) => {
      await step.sleep("block", "20s");
      return "missed";
    },
    stop,
  );
  const keys = new Set<string>();
  let total = 0,
    max = 0,
    collision = false;
  add(
    "limits",
    async (ctx) => {
      const key = ctx.event.data.key;
      if (keys.has(key)) collision = true;
      keys.add(key);
      max = Math.max(max, ++total);
      await Bun.sleep(700);
      total--;
      keys.delete(key);
      return number(ctx);
    },
    { concurrency: [{ limit: 2 }, { limit: 1, key: "event.data.key" }] },
    5,
  );
  add("middleware", () => true);
  add("context", async ({ runId }) => {
    await Bun.sleep(1);
    const store = await getAsyncCtx();
    return {
      app: store?.app === client,
      run: store?.execution?.ctx.runId === runId,
    };
  });
  add("typed", ({ event }) => event.data.n + 1);
  const send = (id: string, n = 1, key = id) =>
    client.send({ name: "check/" + id, data: { n, key } });
  async function start() {
    for (const id of Object.keys(counts)) if (id !== "child") await send(id);
    await Bun.sleep(250);
    for (const id of ["batch", "throttle", "rate", "debounce"]) {
      await send(id, 2);
      await Bun.sleep(200);
      await send(id, 3);
    }
    for (const [i, key] of ["b", "c", "limits", "b"].entries())
      await send("limits", i + 2, key);
  }
  async function resume() {
    await send("single", 2);
    for (const id of ["match", "filter"]) {
      await client.send({
        name: "reply/" + id,
        data: { key: "wrong", ok: false },
      });
      await Bun.sleep(200);
      await client.send({ name: "reply/" + id, data: { key: id, ok: true } });
    }
    await send("stop", 1, "cancel");
  }
  return {
    functions,
    pending,
    client,
    counts,
    start,
    resume,
    observations: () => ({
      hooks,
      failures,
      retries,
      throttled: starts.length === 3 && starts[2] - starts[0] >= 1800,
      max,
      collision,
    }),
  };
}
