import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as fc from "fast-check";
import { encryptionMiddleware, Inngest, serve } from "./index.js";

const numRuns = Number(process.env.VEIN_FUZZ_TRIALS ?? 1000);
if (!Number.isSafeInteger(numRuns) || numRuns < 1) throw new Error("Invalid VEIN_FUZZ_TRIALS");
const timeout = Math.max(15000, numRuns * 10);

test("SDK event and step round trips across supported key encodings", async () => {
  await fc.assert(fc.asyncProperty(
    fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.string(), async (bytes, text) => {
      const key = Buffer.from(bytes);
      let event: any;
      const sender = new Inngest({
        id: "sender", middleware: [encryptionMiddleware({ key: key.toString("base64") })],
        fetch: async (_, init) => {
          [event] = JSON.parse(String(init?.body));
          return Response.json({ ids: [event.id] });
        },
      });
      await sender.send({ name: "go", data: { text } });
      const client = new Inngest({
        id: "receiver", isDev: true, middleware: [encryptionMiddleware({ key: key.toString("hex") })],
      });
      const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step, event }) =>
        step.run("a", () => event.data.text));
      const { POST } = serve({ client, functions: [fn] });
      const invoke = (steps = {}) => POST(new Request("http://localhost/?fnId=task", {
        method: "POST", body: JSON.stringify({ event, steps, ctx: { run_id: "run" } }),
      }));
      const first = await invoke();
      expect(first.status).toBe(206);
      const [op] = await first.json();
      expect(op.data.__vein_enc_v1).toBe(true);
      const completed = await invoke({ a: { data: op.data } });
      expect(completed.status).toBe(200);
      expect(await completed.json()).toBe(text);
    }), { numRuns, seed: 306 });
}, timeout);

test("SDK key length contract", () => {
  for (const length of [0, 1, 16, 31, 33]) {
    const bytes = Buffer.alloc(length);
    for (const key of [bytes, bytes.toString("hex"), bytes.toString("base64")]) {
      expect(() => encryptionMiddleware({ key })).toThrow();
    }
  }
});

test("serve accepts signed JSON from an independent HMAC implementation", async () => {
  const client = new Inngest({ id: "receiver", isDev: false });
  const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ event }) => event.data);
  const signingKey = "fixture-key";
  const { POST } = serve({ client, functions: [fn], signingKey });
  const post = (body: string, signature: string) => POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body, headers: { "X-Inngest-Signature": signature },
  }));
  function sign(body: string, ts: number) {
    const mac = createHmac("sha256", signingKey).update(body + ts).digest("hex");
    return `t=${ts}&s=${mac}`;
  }
  await fc.assert(fc.asyncProperty(fc.string(), async text => {
    const body = JSON.stringify({ event: { name: "go", data: { text } }, ctx: { run_id: "run" } });
    const result = await post(body, sign(body, Math.floor(Date.now() / 1000)));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ text });
  }), { numRuns, seed: 307 });

  const body = JSON.stringify({ event: { name: "go", data: {} }, ctx: { run_id: "run" } });
  const now = Math.floor(Date.now() / 1000);
  for (const header of ["", "invalid", "t=1", sign(body, now - 3600), sign(body, now + 3600)]) {
    expect((await post(body, header)).status).toBe(401);
  }
  expect((await post(body + " ", sign(body, now))).status).toBe(401);
}, timeout);
