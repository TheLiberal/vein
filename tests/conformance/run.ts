import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepStrictEqual, ok } from "node:assert";
import { suite } from "./workflows";
import allowlist from "./allowlist.json";

function port() {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = String(listener.port);
  listener.stop();
  return port;
}
async function run(oracle: boolean) {
  const p = port(),
    host = "127.0.0.1",
    url = "http://" + host + ":" + p;
  const [sdk, { serve }, { getAsyncCtx }] = oracle
    ? await Promise.all([
        import("inngest"),
        import("inngest/bun"),
        import("inngest/experimental"),
      ])
    : await Promise.all([
        import("@vein-dev/sdk"),
        import("@vein-dev/sdk/bun"),
        import("@vein-dev/sdk/experimental"),
      ]);
  const eventKey = crypto.randomUUID();
  const token = crypto.randomUUID();
  const headers: Record<string, string> = oracle
    ? {}
    : { Authorization: "Bearer " + token };
  const test = suite(sdk, getAsyncCtx, url, eventKey);
  const server = Bun.serve({ hostname: host, port: 0, fetch: serve(test) });
  const endpoint = "http://" + host + ":" + server.port + "/api/inngest";
  const dir = mkdtempSync(join(tmpdir(), "conformance-"));
  const proc = Bun.spawn(
    oracle
      ? [
          "inngest",
          "--log-level",
          "error",
          "dev",
          "--host",
          host,
          "--no-discovery",
          "--no-poll",
          "-p",
          p,
          "--connect-gateway-port",
          port(),
          "--connect-gateway-grpc-port",
          port(),
          "--connect-executor-grpc-port",
          port(),
        ]
      : [
          join(import.meta.dir, "../../bin/vein"),
          "--port",
          p,
          "--db",
          join(dir, "test.db"),
          "--poll-ms",
          "20",
        ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ...(oracle
          ? {}
          : { VEIN_ADMIN_TOKEN: token, VEIN_EVENT_KEY: eventKey }),
      },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  async function post(path: string, body: any) {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: any = await res.json();
    if (!res.ok || json.errors) throw Error(JSON.stringify(json));
    return json;
  }
  async function runs() {
    if (!oracle)
      return (
        (await (
          await fetch(url + "/v1/runs?limit=100", { headers })
        ).json()) as any
      ).data;
    const result = await post("/v0/gql", {
      query:
        '{runs(first:100,orderBy:[],filter:{from:"2020-01-01T00:00:00Z"}){edges{node{id status output function{slug}}}}}',
    });
    return result.data.runs.edges.map(({ node }: any) => ({
      ...node,
      functionId: node.function.slug,
    }));
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) throw Error("engine exited");
      if ((await fetch(url + "/health").catch(() => null))?.ok) break;
      if (i === 99) throw Error("Engine health check timed out");
      await Bun.sleep(100);
    }
    const sync = oracle
      ? await fetch(endpoint, { method: "PUT" })
      : await post("/api/v1/apps/sync", { url: endpoint });
    if (oracle ? !sync.ok : sync.synced !== test.functions.length)
      throw Error(oracle ? await sync.text() : JSON.stringify(sync));
    await test.start();
    // Wait until all handlers have reached the durable operations, then
    // allow the executor to commit their responses before sending signals.
    for (let i = 0; i < 100 && test.pending.size; i++) await Bun.sleep(50);
    deepStrictEqual([...test.pending], [], "handlers never started");
    await Bun.sleep(500);
    await test.resume();
    let rows: any[] = [];
    for (let i = 0; i < 100; i++) {
      rows = await runs();
      if (
        Object.entries(test.counts).every(
          ([id, count]) =>
            rows.filter(
              (r) =>
                r.functionId === "check-" + id &&
                ["COMPLETED", "FAILED", "CANCELLED"].includes(r.status),
            ).length >= count,
        ) &&
        rows.some(
          (r) =>
            r.functionId === (oracle ? "check-fatal-failure" : "check-fatal") &&
            r.status === "COMPLETED",
        ) &&
        rows.some(
          (r) => r.functionId === "check-fatal" && r.status === "FAILED",
        ) &&
        test.observations().failures.length
      )
        break;
      await Bun.sleep(250);
    }
    // Include extra runs created by a broken limiter or singleton.
    await Bun.sleep(500);
    rows = await runs();
    if (oracle)
      for (const row of rows) {
        const res: any = await (await fetch(url + "/v1/runs/" + row.id)).json();
        row.output = res.data.output;
      }
    const observations = test.observations();
    const normalized: Record<string, any[]> = {};
    const extension = allowlist.NonRetriableError;
    function error(site: string, value: any) {
      const { name, message } = value;
      ok(typeof name === "string" && typeof message === "string");
      if (extension.sites.includes(site)) {
        deepStrictEqual(
          name,
          oracle ? extension.oracle : extension.vein,
          site + " error name",
        );
        return { name: extension.oracle, message };
      }
      return { name, message };
    }
    for (const row of rows) {
      let id = row.functionId.replace(/^check-/, "");
      // Vein schedules compensation on the original function.
      if (!oracle && id === "fatal" && row.status === "COMPLETED")
        id = "fatal-failure";
      const { status, output } = row;
      let value = output;
      if (status === "FAILED") value = error(id, oracle ? output : row.error);
      if (status === "CANCELLED") value = null;
      if (id === "invoke-failure") value = { ...output, ...error(id, output) };
      (normalized[id] ??= []).push({ status, value });
    }
    for (const list of Object.values(normalized))
      list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const expected = { ...test.counts, "fatal-failure": 1 };
    deepStrictEqual(
      Object.fromEntries(
        Object.entries(normalized).map(([k, v]) => [k, v.length]),
      ),
      expected,
    );
    for (const [id, list] of Object.entries(normalized)) {
      const statuses =
        id === "child"
          ? ["CANCELLED", "COMPLETED", "FAILED"]
          : [
              id === "cancel"
                ? "CANCELLED"
                : id === "fatal"
                  ? "FAILED"
                  : "COMPLETED",
            ];
      deepStrictEqual(
        list.map((r) => r.status),
        list.length === 1 || id === "child"
          ? statuses
          : list.map(() => "COMPLETED"),
        id,
      );
    }
    const value = (id: string) => normalized[id][0].value;
    deepStrictEqual(value("parallel").peak, 2);
    deepStrictEqual(value("recover"), { bad: 2, fallback: 2 });
    deepStrictEqual(value("siblings"), {
      calls: { terminal: 1, transient: 2, fallback: 2 },
      statuses: ["rejected", "fulfilled"],
    });
    deepStrictEqual(value("retry"), [0, 1]);
    deepStrictEqual(value("catch"), {
      name: "Error",
      message: "broken",
      caught: true,
    });
    deepStrictEqual(value("invoke-cancel").status, "Cancelled");
    deepStrictEqual(value("invoke-failure").caught, true);
    deepStrictEqual(value("match"), { key: "match", ok: true });
    deepStrictEqual(value("filter"), { key: "filter", ok: true });
    deepStrictEqual(value("timeout"), null);
    deepStrictEqual(value("debounce"), 3);
    deepStrictEqual(value("batch"), [1, 2, 3]);
    deepStrictEqual(value("context"), { app: true, run: true });
    deepStrictEqual(observations.hooks, [
      "init-a",
      "init-b",
      "in-a",
      "in-b",
      "after-b",
      "after-a",
      "out-b",
      "out-a",
    ]);
    deepStrictEqual(observations.retries, [0]);
    deepStrictEqual(observations.failures.length, 1);
    deepStrictEqual(observations.max, 2);
    ok(
      !observations.collision && observations.throttled,
      "concurrency or throttle violation",
    );
    console.log(
      oracle ? "Inngest" : "Vein",
      Object.keys(expected).length,
      "workflows,",
      rows.length,
      "runs",
    );
    return {
      normalized,
      ...observations,
      failures: observations.failures.map((e) => error("onFailure", e)),
    };
  } finally {
    server.stop(true);
    proc.kill();
    const force = setTimeout(() => proc.kill("SIGKILL"), 5000);
    await proc.exited;
    clearTimeout(force);
    rmSync(dir, { recursive: true, force: true });
  }
}
const oracle = await run(true);
const target = await run(false);
deepStrictEqual(target, oracle);
console.log("Conformance passed");
