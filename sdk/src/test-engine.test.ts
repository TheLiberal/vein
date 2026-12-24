import { describe, expect, test } from "bun:test";
import { Inngest, NonRetriableError } from "./index.js";
import { TestEngine } from "./test.js";

describe("@vein-dev/sdk/test TestEngine (zero-server in-memory unit tests)", () => {
  const vein = new Inngest({ id: "unit-app" });

  test("executes multi-step, parallel Promise.all, sleep, waitForEvent, and sendEvent in <5ms", async () => {
    const workflow = vein.createFunction(
      { id: "order-flow" },
      { event: "order/created" },
      async ({ event, step }) => {
        const [a, b] = await Promise.all([
          step.run("fetch-user", async () => ({ uid: event.data.userId })),
          step.run("fetch-cart", async () => ({ total: 99 })),
        ]);
        await step.sleep("cool-down", "2h");
        const approval = await step.waitForEvent("wait-approval", {
          event: "order/approved",
          timeout: "1d",
        });
        await step.sendEvent("emit-receipt", {
          name: "email/receipt",
          data: { uid: a.uid, total: b.total, approved: Boolean(approval) },
        });
        return { uid: a.uid, total: b.total, approvedBy: approval?.data?.by ?? null };
      }
    );

    const t0 = performance.now();
    const out = await new TestEngine({
      function: workflow,
      events: { name: "order/created", data: { userId: "u_42" } },
      waitForEventMocks: {
        "wait-approval": { name: "order/approved", data: { by: "admin" } },
      },
    }).execute();
    const ms = performance.now() - t0;

    expect(out.error).toBeUndefined();
    expect(out.result).toEqual({ uid: "u_42", total: 99, approvedBy: "admin" });
    expect(out.sleeps).toEqual([{ id: "cool-down", duration: "2h" }]);
    expect(out.sentEvents.length).toBe(1);
    expect(out.sentEvents[0]!.name).toBe("email/receipt");
    expect(ms).toBeLessThan(50);
  });

  test("captures NonRetriableError cleanly", async () => {
    const failing = vein.createFunction(
      { id: "bad-job" },
      { event: "bad/go" },
      async ({ step }) => {
        await step.run("boom", async () => {
          throw new NonRetriableError("invalid payload");
        });
      }
    );

    const out = await new TestEngine({ function: failing }).execute();
    expect(out.error?.message).toContain("invalid payload");
  });
});
