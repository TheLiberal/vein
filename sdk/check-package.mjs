import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { once } from "node:events";

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));
// Exercise the first import with the workflow clock already frozen.
const realTimeout = globalThis.setTimeout;
try {
  globalThis.setTimeout = () => 0;
  const { Inngest, TestEngine } = await import(pkg.name);
  const app = new Inngest({ id: "frozen" });
  const task = app.createFunction({ id: "task" }, { event: "go" }, async ({ step }) => {
    await step.sleep("delay", "1m");
    return step.run("answer", () => 42);
  });
  assert.equal((await new TestEngine({ function: task }).execute()).result, 42);
} finally {
  globalThis.setTimeout = realTimeout;
}

for (const key of Object.keys(pkg.exports)) {
  const path = pkg.name + key.slice(1);
  assert.deepEqual(Object.keys(await import(path)).sort(), Object.keys(require(path)).sort(), path);
}

for (const load of [require, path => import(path)]) {
  const { Inngest } = await load(pkg.name);
  const client = new Inngest({ id: "smoke", isDev: true });
  const functions = [client.createFunction({ id: "task" }, { event: "go" }, ({ event }) => event.data)];
  const opts = { client, functions };
  const path = "/?fnId=task";
  const body = JSON.stringify({ event: { name: "go", data: 123 } });
  const init = { method: "POST", body };
  const { createServer } = await load(pkg.name + "/node");
  const server = createServer(opts);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const result = await fetch("http://127.0.0.1:" + server.address().port + path, init);
    assert.equal(await result.json(), 123);
    const emptyPost = await fetch(result.url, { method: "POST" });
    assert.equal(emptyPost.status, 400);
    assert.equal((await emptyPost.json()).error, "Invalid JSON body");
  } finally {
    server.close();
  }
  for (const name of ["bun", "cloudflare", "sveltekit"]) {
    const { serve } = await load(pkg.name + "/" + name);
    const request = new Request("http://localhost" + path, init);
    const result = await serve(opts)(name === "bun" ? request : { request });
    assert.equal(await result.json(), 123);
    const emptyRequest = new Request(request.url, { method: "POST" });
    const emptyPost = await serve(opts)(name === "bun" ? emptyRequest : { request: emptyRequest });
    assert.equal(emptyPost.status, 400);
    assert.equal((await emptyPost.json()).error, "Invalid JSON body");
  }
  const lambda = await load(pkg.name + "/lambda");
  const result = await lambda.serve(opts)({
    httpMethod: "POST", path: "/", headers: { host: "localhost" },
    queryStringParameters: { fnId: "task" }, body,
  });
  assert.equal(result.body, "123");
  const gateway = lambda.serve(opts);
  const empty = { path: "/", headers: null, requestContext: { domainName: "localhost" }, isBase64Encoded: true };
  assert.equal((await gateway({ ...empty, httpMethod: "GET" })).statusCode, 200);
  assert.equal((await gateway({ ...empty, httpMethod: "HEAD", body: "" })).statusCode, 405);
  assert.equal((await gateway({ ...empty, httpMethod: "POST", queryStringParameters: { fnId: "task" }, body: null })).statusCode, 400);
  const fastify = await load(pkg.name + "/fastify");
  assert.equal(fastify.frameworkName, "fastify");
  assert.equal(typeof fastify.serve, "function");
  assert.equal(typeof fastify.default, "function");
  assert.equal(fastify.default, fastify.fastifyPlugin);
  let sent;
  await fastify.serve(opts)({ url: path, headers: {}, ...init }, {
    code() {}, header() {}, send(value) { sent = value; },
  });
  assert.equal(sent, "123");
  await fastify.serve(opts)({ url: path, headers: {}, method: "POST" }, {
    code(status) { assert.equal(status, 400); }, header() {}, send(value) { sent = value; },
  });
  assert.equal(JSON.parse(sent).error, "Invalid JSON body");
}

// An ESM application can be served by a CommonJS framework adapter and vice versa.
const esm = await import(pkg.name);
const cjs = require(pkg.name);
assert.equal(esm.StepError, cjs.StepError);
assert.equal(esm.Inngest, cjs.Inngest);
const { getAsyncCtx } = await import(pkg.name + "/experimental");
let initCount = 0;
const client = new esm.Inngest({ id: "mixed", isDev: true, middleware: [
  new esm.InngestMiddleware({ name: "once", init() { initCount++; return {}; } }),
] });
const fn = client.createFunction({ id: "task" }, { event: "go" }, async () => (await getAsyncCtx()).runId);
for (const adapter of [require(pkg.name + "/next"), await import(pkg.name + "/next")]) {
  const result = await adapter.serve({ client, functions: [fn] }).POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: { name: "go", data: {} }, ctx: { run_id: "mixed" } }),
  }));
  assert.equal(await result.json(), "mixed");
}
assert.equal(initCount, 1);

// A bundled ESM application cannot use require() for Node built-ins.
const { build } = await import("esbuild");
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { Inngest } from "@vein-dev/sdk";
      import { serve } from "@vein-dev/sdk/edge";
      export { createServer } from "@vein-dev/sdk/node";
      export { serve as lambda } from "@vein-dev/sdk/lambda";
      export { serve as fastify } from "@vein-dev/sdk/fastify";
      const client = new Inngest({ id: "bundled", isDev: true });
      const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ event }) => event.data);
      export const handler = serve({ client, functions: [fn] });
    `,
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const bundled = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const response = await bundled.handler(new Request("http://localhost/?fnId=task", {
  method: "POST", body: JSON.stringify({ event: { name: "go", data: 5 } }),
}));
assert.equal(response.status, 200);
assert.equal(await response.json(), 5);

// Limit the Next Edge entry to supported Node imports and simulate its
// throwing MessageChannel stub when a fresh callback needs to be scheduled.
const edge = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { Inngest } from "@vein-dev/sdk";
      import { serve } from "@vein-dev/sdk/next";
      const client = new Inngest({ id: "edge", isDev: true });
      const fn = client.createFunction({ id: "task" }, { event: "go" }, ({ step }) =>
        step.run("answer", input => input.value, { value: 42 }));
      export const { POST } = serve({ client, functions: [fn] });
    `,
  },
  bundle: true, platform: "browser", format: "esm", write: false,
  plugins: [{ name: "edge-imports", setup(build) {
    build.onResolve({ filter: /^node:/ }, ({ path }) =>
      ["node:async_hooks", "node:util"].includes(path) ? { path, external: true } :
        { errors: [{ text: "Unexpected Edge import " + path }] });
  } }],
});
const edgeRoute = await import("data:text/javascript;base64," + Buffer.from(edge.outputFiles[0].contents).toString("base64"));
const channel = globalThis.MessageChannel;
try {
  globalThis.MessageChannel = class { constructor() { throw new Error("Unsupported Edge API"); } };
  const res = await edgeRoute.POST(new Request("http://localhost/?fnId=task", {
    method: "POST", body: JSON.stringify({ event: { name: "go" }, ctx: { run_id: "edge" } }),
  }));
  assert.equal(res.status, 206);
  assert.equal((await res.json())[0].data, 42);
} finally {
  globalThis.MessageChannel = channel;
}
