import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";

const binary = resolve(import.meta.dir, "../../bin/vein");
const hostname = "127.0.0.1";
const json = { "content-type": "application/json" };

function port() {
  const socket = Bun.listen({ hostname, port: 0, socket: { data() {} } });
  const value = socket.port;
  socket.stop();
  return value;
}

async function request(url: string, init?: RequestInit) {
  return fetch(url, { signal: AbortSignal.timeout(3000), ...init });
}

async function checkBody(url: string, key: string) {
  const body = ' { "event" : { "name":"canary/start", "data":{"value":"ż"} } }\n';
  const t = Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", key).update(body + t).digest("hex");
  const headers = { ...json, "x-inngest-signature": `t=${t}&s=${mac}` };
  const post = (body: string) => request(url + "?fnId=canary-pipeline", { method: "POST", headers, body });
  assert.equal((await post(body.trim())).status, 401);
  const signed = await post(body);
  assert.equal(signed.status, 206);
  assert.equal((await signed.json())[0].data, "ż ✓");
}

async function run(framework: string, mode: string) {
  console.log(`Starting ${framework} (${mode})`);
  const connect = framework === "connect";
  const key = randomUUID();
  const eventKey = randomUUID();
  const adminToken = randomUUID();
  const enginePort = port();
  const engine = `http://${hostname}:${enginePort}`;
  const appPort = port();
  const app = `http://${hostname}:${appPort}`;
  const turns: { kind: string | number; time: number }[] = [];
  function record(status: number, body: string) {
    const kind = status === 206 ? JSON.parse(body)[0].op : status;
    turns.push({ kind, time: performance.now() });
  }

  // Observe actual callback responses or the same responses inside Connect acks.
  let registered = false;
  const proxy = Bun.serve({
    hostname, port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      const headers = new Headers(req.headers);
      for (const name of ["host", "content-length", "connection", "accept-encoding"]) headers.delete(name);
      headers.set("accept-encoding", "identity");
      const body = await req.text();
      // Record before forwarding. The engine can expose COMPLETED to the
      // run query before the final acknowledgement response reaches us.
      if (connect && pathname === "/v1/connect/ack") {
        const ack = JSON.parse(body);
        record(ack.status, ack.body);
      }
      const res = await request((connect ? engine : app) + pathname + search, {
        method: req.method, headers, body,
      });
      if (connect && res.ok && pathname === "/fn/register") registered = true;
      if (!connect && req.method === "POST") record(res.status, await res.clone().text());
      return res;
    },
  });
  const origin = `http://${hostname}:${proxy.port}`;
  const children: Bun.Subprocess[] = [];
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1",
    VEIN_SIGNING_KEY: key, VEIN_SERVE_HOST: origin, PORT: String(appPort),
    ENGINE: connect ? origin : engine,
  };
  function start(cmd: string[], extraEnv = {}) {
    children.push(Bun.spawn(cmd, { env: { ...env, ...extraEnv }, stdout: "inherit", stderr: "inherit" }));
  }
  async function until(label: string, predicate: () => Promise<boolean>) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      assert(!children.some(p => p.exitCode !== null || p.signalCode), "child exited during " + label);
      if (await predicate()) return;
      await Bun.sleep(50);
    }
    throw new Error(`Timeout during ${label}: ${JSON.stringify(turns)}`);
  }
  const admin = { ...json, authorization: "Bearer " + adminToken };
  try {
    start([binary, "--port", String(enginePort), "--db", randomUUID() + ".db", "--poll-ms", "15"], {
      VEIN_ADMIN_TOKEN: adminToken, VEIN_EVENT_KEY: eventKey,
    });
    await until("engine startup", async () => request(engine + "/healthz").then(r => r.ok, () => false));
    if (framework === "next") {
      start(["node", "node_modules/next/dist/bin/next", "start", "-H", hostname]);
    } else {
      start([framework === "bun" ? "bun" : "node", "worker.js", framework, mode]);
    }
    if (connect) {
      await until("Connect registration", async () => registered);
      for (const route of ["poll", "ack"]) {
        const res = await request(engine + "/v1/connect/" + route, { method: "POST", headers: json, body: "{}" });
        assert.equal(res.status, 401);
      }
    } else {
      const path = framework === "next" && mode === "cjs" ? "/api/commonjs" : "/api/vein";
      const url = app + path;
      await until("app startup", async () => request(url).then(r => r.ok, () => false));
      assert.equal((await request(url, { method: "PUT", headers: { "x-vein-pull-sync": "1" } })).status, 401);
      await checkBody(url, key);
      const sync = await request(engine + "/api/v1/apps/sync", {
        method: "POST", headers: admin, body: JSON.stringify({ url: origin + path }),
      });
      assert.equal((await sync.json()).synced, 1);
    }
    const event = await request(engine + "/e/" + eventKey, {
      method: "POST", headers: json, body: JSON.stringify({ name: "canary/start", data: { value: "café" } }),
    });
    assert.equal(event.status, 200);
    await until("completion", async () => {
      const res = await request(engine + "/v1/runs/search/canary-pipeline", { headers: admin });
      const run = (await res.json()).data[0];
      if (!run || run.status !== "COMPLETED") return false;
      assert.deepEqual(run.output, { result: "café ✓!", attempt: 1 });
      return true;
    });
    assert.deepEqual(turns.map(t => t.kind), ["StepRun", "Sleep", "StepRun", 500, 200]);
    assert(turns[2].time - turns[1].time >= 280, "sleep resumed early");
    console.log(`PASS ${framework} (${mode})`);
  } finally {
    const [engineProcess, worker] = children;
    if (worker) {
      worker.kill(connect ? "SIGTERM" : "SIGKILL");
      const timeout = setTimeout(() => worker.kill("SIGKILL"), 5000);
      await worker.exited;
      clearTimeout(timeout);
    }
    await proxy.stop(true);
    engineProcess?.kill("SIGKILL");
    await engineProcess?.exited;
  }
}

const selected = Bun.argv.slice(2);
for (const framework of selected.length ? selected : ["next", "hono", "express", "bun", "connect"]) {
  for (const mode of ["esm", "cjs"]) await run(framework, mode);
}
