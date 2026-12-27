import { Miniflare, Response, WebSocketPair } from "miniflare";
import { sign, digest, sealEventKey } from "../route.ts";
import assert from "node:assert/strict";
const tenant = crypto.randomUUID(),
  secret = crypto.randomUUID(),
  watermark = crypto.randomUUID(),
  key = await sealEventKey(tenant + "." + "a".repeat(64), secret);
let offline = false,
  epoch = 1,
  keys = [await digest(key)],
  version = 1;
const received = [];
const readerKey = "vein_ro_" + tenant + "_" + "a".repeat(43);
const writerKey = "vein_rw_" + tenant + "_" + "b".repeat(43);
const mf = new Miniflare({
  modules: true,
  scriptPath: "dist/worker.js",
  compatibilityDate: "2026-06-01",
  durableObjects: { JOURNAL: { className: "Journal", useSQLite: true } },
  bindings: {
    DIRECTORY: "https://dir.test",
    EDGE_TOKEN: secret,
    WATERMARK_TOKEN: watermark,
    ROUTE_SECRET: secret,
  },
  outboundService: async (req) => {
    if (new URL(req.url).pathname === "/management/authorize") {
      const body = await req.json();
      assert.equal(body.id, tenant);
      if (body.scope === "read" && body.token === "reader")
        return Response.json({ origin: "https://host.test", epoch, grant: "cell-read" });
      if (body.importing) {
        assert.equal(body.scope,"owner");
        assert.equal(body.bytes,3);
        assert.equal(body.operation,tenant);
        assert.equal(body.replace,true);
        if(body.action==="prepare")return Response.json({tenant,limit:500000000});
        assert.equal(body.action,"import");
        return Response.json({origin:"https://host.test",epoch,grant:"cell-owner"});
      }
      if (body.token === readerKey) {
        assert.equal(body.scope, "read");
        if (body.inventory === "webhooks")
          return Response.json({origin:"https://host.test",epoch,grant:"legacy-grant"});
        assert.equal(body.inventory, "envs");
        return Response.json({data:[{cell:tenant}]});
      }
      assert.equal(body.scope, "write");
      if (body.token !== "writer" && body.token !== writerKey) return new Response(null, { status: 403 });
      return Response.json({ origin: "https://host.test", epoch, grant: "cell-write" });
    }
    if (new URL(req.url).pathname.startsWith("/manage/")) {
      if(new URL(req.url).pathname.endsWith("/snapshot/import")){
        assert.equal(req.headers.get("authorization"),"Bearer cell-owner");
        assert.equal(req.headers.get("x-vein-sha256"),await digest("abc"));
        assert.equal(await req.text(),"abc");
        return Response.json({offset:3},{status:202});
      }
      assert.equal(req.headers.get("authorization"), req.method === "GET" ? "Bearer cell-read" : "Bearer cell-write");
      assert.equal(req.headers.get("x-vein-tenant-id"), tenant);
      assert.equal(req.headers.get("x-vein-cell-epoch"), String(epoch));
      if (req.method === "GET") return Response.json({ path: new URL(req.url).pathname + new URL(req.url).search });
      return Response.json({ path: new URL(req.url).pathname, body: await req.json() });
    }
    if (offline) return new Response(null, { status: 503 });
    if (new URL(req.url).hostname === "dir.test")
      return Response.json({
        token: await sign(
          {
            tenant,
            epoch,
            keys,
            version,
            origin: "https://host.test",
            expires: Date.now() + 2500,
          },
          secret,
        ),
      });
    if (new URL(req.url).pathname === "/v1/connect/" + tenant) {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => server.send(e.data));
      return new Response(null, { status: 101, webSocket: client });
    }
    received.push([
      req.headers.get("x-vein-cell-epoch"),
      (await req.json()).id,
    ]);
    if (received.at(-1)[1] === "poison")
      return new Response(null, { status: 400 });
    if (epoch === 1) {
      epoch = 2;
      return new Response(null, { status: 412 });
    }
    return new Response(null, { status: 200 });
  },
});
async function send(path, body, auth = secret) {
  const res = await mf.dispatchFetch("https://api.test/" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + auth },
    body: JSON.stringify(body),
  });
  await res.text();
  return res.status;
}
async function wait(count) {
  for (let i = 0; i < 100 && received.length < count; i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, count);
}
try {
  for (const path of ["/v1/runs/r/logs?level=warn&cursor=1", "/v1/runs/r/steps/charge", "/v1/runs/r?compact=true"]) {
    const response = await mf.dispatchFetch("https://api.vein.run" + path, {
      headers: { authorization: "Bearer reader", "x-vein-tenant-id": tenant },
    });
    assert.deepEqual(await response.json(), { path: "/manage/" + tenant + path });
  }
  for(const action of ["prepare","import"]){
    const req = await mf.dispatchFetch("https://api.vein.run/v1/snapshot/"+action+"?operation="+tenant+"&bytes=3&replace=true&offset=0",{
      method:"POST",headers:{authorization:"Bearer owner","x-vein-tenant-id":tenant,"x-vein-sha256":await digest("abc")},
      body:action==="import"?"abc":undefined,
    });
    assert.deepEqual(await req.json(),action==="import"?{offset:3}:{tenant,limit:500000000});
  }
  const inventory = await mf.dispatchFetch("https://api.vein.run/v1/envs", {
    headers:{authorization:"Bearer " + readerKey},
  });
  assert.deepEqual(await inventory.json(), {data:[{cell:tenant}]});
  const legacy = await mf.dispatchFetch("https://api.vein.run/v1/webhooks", {
    headers:{authorization:"Bearer " + readerKey},
  });
  assert.equal(legacy.status,502);
  assert.equal(await legacy.text(),"");
  for (const path of ["/v1/functions/pause", "/v1/functions/unpause", "/v1/runs/run-1/rewind"]) {
    const body = path.endsWith("rewind") ? { env: "dev", stepId: "s" } : { env: "dev", functionId: "f" };
    const control = (token) => mf.dispatchFetch("https://api.vein.run" + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "x-vein-tenant-id": tenant },
      body: JSON.stringify(body),
    });
    assert.equal((await control("reader")).status, 403);
    assert.equal((await control(readerKey)).status,403);
    const write = await mf.dispatchFetch("https://api.vein.run" + path, {
      method:"POST", headers:{authorization:"Bearer " + writerKey}, body:JSON.stringify(body),
    });
    assert.deepEqual(await write.json(), {path:"/manage/" + tenant + path,body});
    assert.deepEqual(await (await control("writer")).json(), { path: "/manage/" + tenant + path, body });
  }
  const upgrade = await mf.dispatchFetch(
    "https://api.vein.run/t/" + tenant + "/v1/connect",
    {
      headers: {
        authorization: "Bearer " + (await digest("signing")),
        upgrade: "websocket",
      },
    },
  );
  assert.equal(upgrade.status, 101);
  const socket = upgrade.webSocket;
  socket.accept();
  const echo = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("connect echo timeout")), 3000);
    socket.addEventListener("message", (e) => {
      clearTimeout(timer);
      resolve(e.data);
    });
  });
  socket.send("poll");
  assert.equal(await echo, "poll");
  socket.close();
  const path = "e/" + key,
    body = [{ name: "created", id: "order-1" }];
  assert.equal(
    await send(path.slice(0, -2) + (path.endsWith("aa") ? "bb" : "aa"), body),
    401,
  );
  const expanded = await mf.dispatchFetch("https://api.test/" + path, {
    method: "POST",
    body: '{"name":"big","data":[' + "1e20,".repeat(15000) + "0]}",
  });
  assert.equal(expanded.status, 413);
  assert.equal(await send(path, body), 202);
  await wait(2);
  assert.deepEqual(received, [
    ["1", "order-1"],
    ["2", "order-1"],
  ]);
  assert.equal(await send(path, body), 202);
  assert.equal(await send(path, [{ name: "changed", id: "order-1" }]), 409);
  assert.equal(await send("replay", { tenant, after: 0 }), 200);
  await wait(3);
  assert.equal(
    await send(path, [
      { name: "reject", id: "poison" },
      { name: "created", id: "after" },
    ]),
    202,
  );
  await wait(5);
  assert.equal(received.at(-1)[1], "after");
  assert.equal(await send("watermark", { tenant, after: 3 }), 401);
  assert.equal(await send("watermark", { tenant, after: 4 }, watermark), 400);
  assert.equal(await send("watermark", { tenant, after: 3 }, watermark), 200);
  const status = await (
    await mf.dispatchFetch("https://api.test/status", {
      method: "POST",
      headers: { authorization: "Bearer " + secret },
      body: JSON.stringify({ tenant }),
    })
  ).json();
  assert.equal(status.watermark, 3);
  assert.equal(status.pruned, 0);
  assert.equal(status.groups.find((r) => r.delivered === -1).total, 1);
  assert.deepEqual(status.alarms, { backlog: false, storage: false });
  offline = true;
  await new Promise((resolve) => setTimeout(resolve, 2600));
  assert.equal(await send(path, [{ id: "outage", name: "created" }]), 202);
  offline = false;
  keys = [];
  version++;
  assert.equal(await send("invalidate", { tenant, version }), 200);
  assert.equal(await send(path, body), 401);
  assert.equal(await send(path, "x".repeat(100000)), 413);
  console.log(
    "Worker journal, epoch retry, replay, revocation and payload limits passed",
  );
} finally {
  await mf.dispose();
}
