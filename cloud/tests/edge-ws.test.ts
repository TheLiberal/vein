import { expect, test } from "bun:test";
import { cellToken, digest, sealEventKey, sign } from "../route";
import { gateway } from "../edge-gateway/connect";
import worker, { bounded } from "../edge-gateway/worker";
import { sessionRequest, sockets } from "../host-agent/agent";

async function fixture(payload?: string) {
  const env = {
    DIRECTORY: "https://control.test",
    EDGE_TOKEN: crypto.randomUUID(),
    ROUTE_SECRET: crypto.randomUUID(),
  };
  const tenant = crypto.randomUUID();
  const cell = {
    id: tenant,
    epoch: 1,
    version: 1,
    signing: await digest(crypto.randomUUID()),
    ingress: await cellToken(tenant, 1, env.ROUTE_SECRET),
  };
  const route = {
    tenant,
    epoch: 1,
    version: 1,
    origin: "https://pool.test",
    keys: [],
  };
  const calls: string[] = [];
  let held = true;
  const engine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        req.headers.get("authorization") !== "Bearer " + cell.signing ||
        req.headers.get("x-vein-cell-epoch") !== "1"
      )
        return new Response(null, { status: 401 });
      const ack = url.pathname.endsWith("/ack")
        ? ((await req.json()) as { runId: string })
        : undefined;
      if (ack?.runId === "parser-limit")
        return new Response("unfenced", { status: 413 });
      if (ack?.runId === "stale")
        return Response.json(
          {},
          { status: 409, headers: { "x-vein-cell-epoch": "1" } },
        );
      calls.push(url.pathname + url.search);
      const messages = [
        { id: 1, channel: "orders", topic: "private", data: "secret" },
        { id: 2, channel: "billing", topic: "update", data: "secret" },
        { id: 3, channel: "orders", topic: "update", data: "ready" },
      ].filter((row) => row.id > Number(url.searchParams.get("after")));
      return Response.json(
        url.pathname.endsWith("/poll")
          ? { runs: [{ runId: "job", payload }] }
          : url.pathname.includes("messages")
            ? { messages }
            : { ok: true },
        { headers: { "x-vein-cell-epoch": "1" } },
      );
    },
  });
  const agent = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    websocket: sockets,
    fetch(req, server) {
      return sessionRequest(req, server, cell, () => held, engine.url.origin);
    },
  });
  let socket: WebSocket | undefined;
  async function send(
    path: string,
    key = cell.signing,
    data?: object,
    headers: Record<string, string> = {},
  ) {
    const req = new Request("https://api.vein.run" + path, {
      method: data ? (path.endsWith("register") ? "PUT" : "POST") : "GET",
      headers: {
        authorization: "Bearer " + key,
        "x-vein-tenant": tenant,
        ...headers,
      },
      body: data && JSON.stringify(data),
    });
    return (await gateway(req, env, bounded, async (url, init) => {
      if (url === env.DIRECTORY + "/route")
        return Response.json({
          token: await sign(
            { ...route, expires: Date.now() + 30000 },
            env.ROUTE_SECRET,
          ),
        });
      if (!url.startsWith(route.origin + "/") || !url.endsWith("/" + tenant))
        throw Error();
      const target = agent.url.origin + new URL(url).pathname;
      if (new Headers(init.headers).has("upgrade")) {
        const headers = new Headers(init.headers);
        headers.delete("upgrade");
        socket = new (
          WebSocket as unknown as new (
            url: string,
            options: Bun.WebSocketOptions,
          ) => WebSocket
        )(target.replace("http:", "ws:"), { headers });
        // Bun uses its WebSocket constructor instead of the Workers 101 Response.
        return { status: 101 } as Response;
      }
      return fetch(target, init);
    }))!;
  }
  async function mint() {
    const res = await send("/realtime/token", cell.signing, {
      channel: "orders",
      topics: ["update"],
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }
  return {
    cell,
    agentOrigin: agent.url.origin,
    route,
    calls,
    send,
    mint,
    tenant,
    release() {
      held = false;
    },
    get socket() {
      return socket!;
    },
    [Symbol.dispose]() {
      socket?.close();
      agent.stop(true);
      engine.stop(true);
    },
  };
}
test("SDK registration, poll and ack require the active tenant signing key", async () => {
  using f = await fixture();
  const path = "/t/" + f.tenant + "/v1/connect/poll";
  expect((await f.send(path, "a".repeat(64), {})).status).toBe(401);
  expect(
    (
      await f.send(
        path,
        undefined,
        {},
        { "x-vein-tenant": crypto.randomUUID() },
      )
    ).status,
  ).toBe(401);
  expect(
    (await f.send("/fn/register", undefined, { url: "https://example.com" }))
      .status,
  ).toBe(400);
  expect(f.calls).toEqual([]);
  expect(
    (await f.send("/fn/register", undefined, { url: "connect://" })).ok,
  ).toBeTrue();
  expect(
    await (await f.send(path, undefined, { claimTokens: true })).json(),
  ).toEqual({ runs: [{ runId: "job" }] });
  expect(
    (
      await f.send("/v1/connect/ack", undefined, {
        runId: "job",
        body: "x".repeat(200000),
      })
    ).ok,
  ).toBeTrue();
  expect(f.calls).toEqual([
    "/fn/register",
    "/v1/connect/poll",
    "/v1/connect/ack",
  ]);
  expect(
    (await f.send("/v1/connect/ack", undefined, { runId: "stale" })).status,
  ).toBe(409);
  f.release();
  expect((await f.send(path, undefined, {})).status).toBe(503);
});
test("scoped subscriptions reject tampering, cross-tenant access, epoch and credential changes", async () => {
  using f = await fixture();
  const path = "/realtime/subscribe",
    token = await f.mint();
  expect(
    (
      await f.send("/realtime/token", "b".repeat(64), {
        channel: "orders",
        topic: "update",
      })
    ).status,
  ).toBe(401);
  expect((await f.send(path, token + "a")).status).toBe(401);
  expect(
    (
      await f.send(path, token, undefined, {
        "x-vein-tenant": crypto.randomUUID(),
      })
    ).status,
  ).toBe(401);
  for (const query of ["channel=billing", "topic=private", "env=test"])
    expect((await f.send(path + "?" + query, token)).status).toBe(403);
  f.route.epoch++;
  expect((await f.send(path, token)).status).toBe(401);
  f.route.epoch--;
  f.route.version++;
  expect((await f.send(path, token)).status).toBe(401);
  expect(f.calls).toEqual([]);
});
test("SSE filters mixed pages, supports Last-Event-ID and closes on revocation", async () => {
  using f = await fixture();
  const res = await f.send("/realtime/subscribe", await f.mint(), undefined, {
    "last-event-id": "1",
  });
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  const reader = res.body!.getReader();
  let text = "";
  while (!text.includes("ready")) {
    const { value, done } = await reader.read();
    expect(done).toBeFalse();
    text += new TextDecoder().decode(value);
  }
  expect(text).toContain("id: 3");
  expect(text).not.toContain("secret");
  expect(f.calls[0]).toBe("/v1/realtime/messages/orders?after=1");
  f.cell.version++;
  expect((await reader.read()).done).toBeTrue();
});
test("host tolerates bounded clock skew and cancels SSE during polling", async () => {
  using f = await fixture();
  const subscribe = (ttl: number) =>
    fetch(f.agentOrigin + "/realtime/subscribe/" + f.tenant, {
      headers: {
        authorization: "Bearer " + f.cell.ingress,
        "x-vein-cell-epoch": "1",
        "x-vein-credential-version": "1",
        "x-vein-subscription": JSON.stringify({
          tenant: f.tenant,
          epoch: 1,
          version: 1,
          env: "prod",
          after: 0,
          channel: "orders",
          topics: ["update"],
          expires: Date.now() + ttl,
        }),
      },
    });
  expect((await subscribe(-1)).status).toBe(403);
  expect((await subscribe(70000)).status).toBe(403);
  const stream = await subscribe(62000);
  expect(stream.status).toBe(200);
  await stream.body!.cancel();
  expect((await subscribe(-1)).status).toBe(403);
});
test("worker WebSocket stays open after a large poll and reconnects on lease handoff", async () => {
  using f = await fixture("x".repeat(256 * 1024));
  expect(
    (
      await f.send("/v1/connect", undefined, undefined, {
        upgrade: "websocket",
      })
    ).status,
  ).toBe(101);
  const ws = f.socket;
  const message = await new Promise<string>((resolve, reject) => {
    ws.onopen = () =>
      ws.send(JSON.stringify({ op: "poll", body: { claimTokens: true } }));
    ws.onmessage = (e) => resolve(String(e.data));
    ws.onerror = reject;
  });
  expect(JSON.parse(message).body.runs[0].payload.length).toBe(256 * 1024);
  const ack = await new Promise<string>((resolve, reject) => {
    ws.onmessage = (e) => resolve(String(e.data));
    ws.onclose = () => reject(Error("socket closed before ack"));
    ws.send(JSON.stringify({ op: "ack", body: { runId: "job" } }));
  });
  expect(JSON.parse(ack).status).toBe(200);
  f.release();
  expect(
    await new Promise<number>(
      (resolve) => (ws.onclose = (e) => resolve(e.code)),
    ),
  ).toBe(1012);
});
test("browser WebSocket protocol token streams only authorized rows", async () => {
  using f = await fixture();
  const token = await f.mint();
  expect(
    (
      await f.send("/realtime/subscribe", "", undefined, {
        upgrade: "websocket",
        "sec-websocket-protocol": "vein, vein.auth." + token,
      })
    ).status,
  ).toBe(101);
  const message = await new Promise<string>((resolve, reject) => {
    f.socket.onmessage = (e) => resolve(String(e.data));
    f.socket.onerror = reject;
  });
  expect(JSON.parse(message).data).toBe("ready");
});

test("tenant-prefixed event submission authenticates the unprefixed SDK key", async () => {
  const tenant = crypto.randomUUID(),
    secret = crypto.randomUUID();
  const key = await sealEventKey(tenant + "." + "a".repeat(64), secret);
  let forwarded;
  const env = {
    ROUTE_SECRET: secret,
    EDGE_TOKEN: "edge",
    DIRECTORY: "https://control.test",
    JOURNAL: {
      idFromName: (id: string) => id,
      get: () => ({
        fetch: (_: string, init: RequestInit) => {
          forwarded = JSON.parse(String(init.body));
          return Response.json({});
        },
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["JOURNAL"],
  };
  const send = (id: string, environment = "prod") =>
    worker.fetch(
      new Request("https://api.vein.run/t/" + id + "/e/" + key, {
        method: "POST",
        body: "{}",
        headers: { "x-inngest-env": environment },
      }),
      env,
    );
  expect((await send(crypto.randomUUID())).status).toBe(401);
  expect((await send(tenant, "preview")).status).toBe(400);
  expect(forwarded).toBeUndefined();
  expect((await send(tenant)).status).toBe(200);
  expect(forwarded).toMatchObject({ tenant, key: await digest(key) });
});

test("connect enforces Blood's 1 MiB limit and preserves parser 413 without an epoch", async () => {
  using f = await fixture();
  const body = "x".repeat(1024 * 1024);
  for (const path of ["/fn/register", "/v1/connect/ack"]) {
    expect(
      (await f.send(path, undefined, { url: "connect://", body })).status,
    ).toBe(413);
  }
  const rejected = await f.send("/v1/connect/ack", undefined, {
    runId: "parser-limit",
  });
  expect(rejected.status).toBe(413);
  expect(await rejected.text()).toBe("");
  expect(f.calls).toEqual([]);
});
