import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { once } from "node:events";

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));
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
  } finally {
    server.close();
  }
  for (const name of ["bun", "cloudflare", "sveltekit"]) {
    const { serve } = await load(pkg.name + "/" + name);
    const request = new Request("http://localhost" + path, init);
    const result = await serve(opts)(name === "bun" ? request : { request });
    assert.equal(await result.json(), 123);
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
  let sent;
  await fastify.serve(opts)({ url: path, headers: {}, ...init }, {
    code() {}, header() {}, send(value) { sent = value; },
  });
  assert.equal(sent, "123");
}
