#!/usr/bin/env node
import { diffRuns } from "./diff.js";
import { cloudOrigin, isCloud, login, pinCloudSession, pull } from "./cloud.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform, arch, constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseAsset, installBinary } from "./binary.js";
import { inspect, logs, runPath } from "./inspection.js";
import { apiJson, listPage, queryString } from "./http.js";
import { controlRequest, executeControl } from "./controls.js";
import { functionPage, registry } from "./functions.js";
import { runMcpStdioServer } from "./mcp.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
function readCliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {}
  return "0.5.7";
}

const CLI_VERSION = readCliVersion();
const REPO = "TheLiberal/vein";
const DEFAULT_URL = process.env.VEIN_API_KEY !== undefined ? cloudOrigin() : process.env.VEIN_BASE_URL || process.env.INNGEST_BASE_URL || "http://127.0.0.1:8288";

function metadata(row: object): string {
  const fields = ["env", "concurrency", "debounce", "throttle", "rateLimit", "batchEvents", "singleton", "idempotency", "cancelOn",
    "priority", "timeouts", "hasOnFailure", "stepTelemetry", "parentRunId", "childRunIds", "isFailureHandler", "runKind"];
  return Object.entries(row).filter(([key, value]) => fields.includes(key) && value != null)
    .map(([key, value]) => `  ${key}=${JSON.stringify(value)}`).join("");
}

function getFlag(args: string[], name: string, fallback?: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return fallback;
  const value = args[idx + 1];
  if (!value?.trim() || value.startsWith("--") || idx !== args.lastIndexOf(name)) {
    throw new Error(`Expected a single value for ${name}`);
  }
  return value;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function validateConfiguredBinary(): string | undefined {
  if (process.env.VEIN_BIN === undefined) return undefined;
  const configured = resolve(process.env.VEIN_BIN);
  try {
    if (!statSync(configured).isFile()) throw new Error("Not a file");
    accessSync(configured, fsConstants.X_OK);
  } catch {
    throw new Error(`VEIN_BIN must point to an executable file: ${configured}`);
  }
  return configured;
}

async function ensureEngineBinary(): Promise<string> {
  const configured = validateConfiguredBinary();
  if (configured !== undefined) return configured;
  const cacheDir = join(homedir(), ".cache", "vein", `v${CLI_VERSION}`);
  const cachedBin = join(cacheDir, "vein");
  const candidates = [
    resolve(__dirname, "../../bin/vein"),
    resolve(__dirname, "../bin/vein"),
    cachedBin,
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c) && realpathSync(c) !== realpathSync(process.argv[1]!)) return c;
  }

  const asset = releaseAsset(platform(), arch());
  const base = `https://github.com/${REPO}/releases/download/v${CLI_VERSION}`;
  console.error(`\x1b[31m●\x1b[0m Downloading Vein v${CLI_VERSION} (${platform()}/${arch()})...`);
  const [tarRes, sumRes] = await Promise.all([
    fetch(`${base}/${asset}`),
    fetch(`${base}/checksums.txt`),
  ]);
  if (!tarRes.ok || !sumRes.ok) {
    const failed = tarRes.ok ? sumRes : tarRes;
    const hint = failed.status === 404
      ? "Release binaries may still be building. Retry shortly or set VEIN_BIN."
      : "Build locally or set VEIN_BIN.";
    throw new Error(`Failed to download ${failed.url} (HTTP ${failed.status}). ${hint}`);
  }
  const tarBuf = Buffer.from(await tarRes.arrayBuffer());
  const sums = await sumRes.text();
  const match = sums
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.endsWith(`  ${asset}`) || l.endsWith(` ${asset}`));
  if (!match) throw new Error(`Missing checksum entry for ${asset}`);
  const expectedSha = match.split(/\s+/)[0];
  const actualSha = createHash("sha256").update(tarBuf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${asset}: expected ${expectedSha}, got ${actualSha}`);
  }

  installBinary(cacheDir, tarBuf);
  return cachedBin;
}

function printHelp() {
  console.log(`
  VEIN CLI v${CLI_VERSION} — Zero-GC Durable Execution (Blood Engine)

  Usage:
    vein dev [--port 8288] [--db vein.db] [--app http://localhost:3000/api/inngest]
    vein start [--port 8288] [--db /data/vein.db] (requires VEIN_SIGNING_KEY)
    vein runs|inspect|mcp --snapshot FILE           Inspect an offline copy (Node 22.13+)
    vein mcp install [--client claude|cursor|codex|windsurf|all] [--skill] [--dry-run]
    vein diff <runA> <runB>                         Compare two run traces
    vein test <fileOrFnId> [--file FILE] --event JSON
    vein envs|apps|webhooks                         List tenant inventory
    vein push --in FILE [--sha256 HEX] [--operation UUID] [--replace] --dry-run|--confirm
    vein push --activate --confirm                  Resume an imported cell
    vein login                                      Save Cloud token and tenant from environment
    vein pull --out FILE                            Download an owner snapshot
    vein mcp [--url http://127.0.0.1:8288]         Start MCP stdio server for AI agents
    vein status [--url URL]                         Show engine health & run metrics
    vein sync <appUrl> [--url URL]                  Pull-sync an app endpoint
    vein send <eventName> [jsonData] [--id ID] [--env ENV]  Emit an event
    vein functions [--limit N] [--cursor OFFSET]        List functions, optionally paged
    vein runs [--status STATUS] [--fn ID]           List recent runs
    vein inspect <runId> [--compact | --step ID]    Show trace, summary or one result
    vein logs <runId> [--step ID] [--level LEVEL] [--search Q] [--limit N] [--cursor C]
    vein tail [--fn ID | --run ID]                  Follow logs from recent runs
    vein pause <functionId> [--env ENV] [--url URL] [--json]   Hold dispatch
    vein resume <functionId> [--env ENV] [--url URL] [--json]  Release held runs
    vein rewind <runId> --step <stepId> [--env ENV] [--url URL] [--json]
                                                    Re-execute from this step (effects may repeat)
    vein replay <runId | --failed [--fn ID]> [--dry-run] Replay a run or bulk-replay DLQ
    vein cancel <runId | --fn ID> [--dry-run]         Cancel a run or all runs of a fn
    vein events [--limit 25]                        List recent events
    vein init [file]                                Scaffold a Vein durable function
    vein doctor                                     Check engine binary & connectivity
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const baseUrl = (getFlag(args, "--url", DEFAULT_URL) ?? DEFAULT_URL).replace(/\/$/, "");

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (args.some(arg => arg.startsWith("--snapshot=")) ||
      (args.includes("--snapshot") && !["runs", "inspect", "mcp"].includes(cmd!)))
    throw Error("Use --snapshot FILE only with runs, inspect or mcp");
  if (cmd === "login" || cmd === "pull") {
    const target = getFlag(args, "--url", cloudOrigin())!;
    if (cmd === "login") return login(target);
    const out = getFlag(args, "--out");
    if (!out) throw Error("Expected --out FILE");
    return pull(target, out);
  }

  function flags(start: number, values: string[], switches: string[] = []) {
    for (let i = start; i < args.length; i++) {
      const arg = args[i];
      if (switches.includes(arg) && i === args.lastIndexOf(arg)) continue;
      if (!values.includes(arg)) throw Error("Unexpected argument " + arg);
      getFlag(args,arg);
      i++;
    }
  }
  if (cmd === "mcp" && args[1] === "install") {
    flags(2, ["--client"], ["--skill","--dry-run"]);
    const { install } = await import("./install.js");
    console.log(JSON.stringify(install(getFlag(args,"--client"),args.includes("--skill"),args.includes("--dry-run")),null,2));
    return;
  }
  if (cmd === "push") {
    flags(
      1,
      ["--url", "--in", "--sha256", "--operation"],
      ["--dry-run", "--confirm", "--replace", "--activate"],
    );
    if (args.includes("--dry-run") === args.includes("--confirm"))
      throw Error("Choose --dry-run or --confirm");
    const { push } = await import("./push.js");
    console.log(
      JSON.stringify(
        await push(
          getFlag(args, "--url", cloudOrigin())!,
          getFlag(args, "--in"),
          getFlag(args, "--sha256"),
          args.includes("--dry-run"),
          args.includes("--replace"),
          args.includes("--activate"),
          getFlag(args, "--operation"),
        ),
      ),
    );
    return;
  }
  const snapshot = ["runs", "inspect", "mcp"].includes(cmd) && getFlag(args, "--snapshot");
  if (snapshot) {
    if (args.includes("--url")) throw Error("Choose either --snapshot or --url");
    if (cmd === "mcp") return runMcpStdioServer("snapshot:", snapshot);
    const { inspectSnapshot } = await import("./snapshot.js");
    if (cmd === "inspect" && (!args[1] || args[1].startsWith("--"))) throw Error("Missing run ID");
    const data = inspectSnapshot(snapshot, {
      runId: cmd === "inspect" ? args[1] : undefined, limit: getFlag(args, "--limit"), cursor: getFlag(args, "--cursor"),
      functionId: getFlag(args, "--fn"), status: getFlag(args, "--status"), env: getFlag(args, "--env"),
    });
    const stepId = getFlag(args, "--step");
    const compact = args.includes("--compact");
    console.log(JSON.stringify(cmd === "inspect" && (stepId || compact) ? inspect(data, { stepId, compact }) : data, null, 2));
    return;
  }
  if (cmd === "mcp") {
    pinCloudSession(baseUrl);
    await runMcpStdioServer(baseUrl);
    return;
  }

  if (cmd === "dev" || cmd === "start") {

    const port = getFlag(args, "--port", process.env.VEIN_PORT ?? "8288")!;
    const db = getFlag(args, "--db", process.env.VEIN_DB ?? (cmd === "dev" ? ".vein-dev.db" : "vein.db"))!;
    const pollMs = getFlag(args, "--poll-ms", process.env.VEIN_POLL_MS ?? "20")!;
    validateConfiguredBinary();
    const signingKey = getFlag(args, "--signing-key", process.env.VEIN_SIGNING_KEY || process.env.INNGEST_SIGNING_KEY);
    // Match the engine's prefix removal before checking for default key material.
    const material = signingKey?.trim().replace(/^signkey-(prod|test)-/, "").trim();
    if (cmd === "start" && (!material || material === "vein")) {
      throw new Error("Set a non-test VEIN_SIGNING_KEY for production, or use vein dev locally.");
    }
    const bin = await ensureEngineBinary();
    const appUrl = getFlag(args, "--app", process.env.VEIN_APP_URL);
    const spawnArgs = ["--port", port, "--db", db, "--poll-ms", pollMs];
    if (cmd === "start") spawnArgs.push("--prod", "--sync-mode", "full");
    if (appUrl) spawnArgs.push("--app-url", appUrl);

    console.error(`\x1b[31m●\x1b[0m Starting Vein (${cmd}) -> http://127.0.0.1:${port}`);
    console.error(`  Inspector UI : http://127.0.0.1:${port}/`);
    console.error(`  MCP Server   : vein mcp --url http://127.0.0.1:${port}`);
    const child = spawn(bin, spawnArgs, {
      stdio: "inherit",
      env: signingKey === undefined ? process.env : { ...process.env, VEIN_SIGNING_KEY: signingKey },
    });
    let forwarded: NodeJS.Signals | undefined;
    function forward(signal: NodeJS.Signals) {
      forwarded ??= signal;
      child.kill(signal);
    }
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.once("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.once("close", (code, signal) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      const reason = signal ?? forwarded;
      process.exitCode = reason ? 128 + osConstants.signals[reason] : (code ?? 1);
    });
    return;
  }

  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const post = (path: string, body?: unknown, env?: string) => apiJson(baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(env && { "X-Inngest-Env": env }) },
    body: JSON.stringify(body),
  });
  const positional = () => {
    if (!args[1]?.trim() || args[1].startsWith("--") || [".", ".."].includes(args[1])) {
      throw new Error(`Missing or invalid argument for vein ${cmd}`);
    }
    return args[1];
  };

  if (cmd === "test") {
    flags(2,["--file","--event"]);
    const { testFunction } = await import("./local.js");
    const trace = await testFunction(positional(),getFlag(args,"--event"),getFlag(args,"--file"));
    print(trace);
    if (trace.error) process.exitCode = 1;
    return;
  }
  if (cmd === "diff") {
    flags(3,["--url"]);
    print(await diffRuns(baseUrl,positional(),args[2]));
    return;
  }
  if (["envs","apps","webhooks"].includes(cmd)) {
    flags(1,["--url"]);
    print(await apiJson(baseUrl + "/v1/" + cmd));
    return;
  }
  if (cmd === "status") {
    print(await apiJson(baseUrl + "/health"));
    return;
  }
  if (cmd === "sync") {
    print(await post("/api/v1/apps/sync", { url: positional() }));
    return;
  }
  if (cmd === "send" || cmd === "functions") {
    const flags = cmd === "send" ? ["--url", "--id", "--env"] : ["--url", "--limit", "--cursor"];
    const start = cmd === "functions" ? 1 : args[2]?.startsWith("--") ? 2 : 3;
    for (let i = start; i < args.length; i += 2) {
      const flag = args[i]!;
      if (!flags.includes(flag)) throw new Error(`Unexpected argument for vein ${cmd}: ${flag}`);
      getFlag(args, flag);
    }
  }
  if (cmd === "send") {
    const data = args[2] && !args[2].startsWith("--") ? JSON.parse(args[2]) : {};
    const key = isCloud(baseUrl) ? "cloud" : process.env.VEIN_EVENT_KEY || process.env.INNGEST_EVENT_KEY || "cli";
    const env = getFlag(args, "--env");
    if (env && (!/^[!-~](?:[ -~]*[!-~])?$/.test(env) || env === "." || env === "..")) {
      throw new Error("Invalid environment");
    }
    print(await post(`/e/${encodeURIComponent(key)}`, { name: positional(), data, id: getFlag(args, "--id") }, env));
    return;
  }
  if (cmd === "functions") {
    const limit = getFlag(args, "--limit");
    if (limit && !/^[1-9][0-9]*$/.test(limit)) throw new Error("Invalid limit");
    const cursor = getFlag(args, "--cursor");
    const res = limit || cursor
      ? await functionPage(baseUrl, { limit: Number(limit ?? 25), cursor })
      : { data: await registry(baseUrl), nextCursor: null };
    for (const f of res.data ?? []) {
      console.log(`${f.id.padEnd(42)} retries=${f.retries} triggers=${JSON.stringify(f.triggers)}${metadata(f)}`);
    }
    if (res.nextCursor) console.error(`Next page: --cursor ${res.nextCursor}`);
    return;
  }
  if (cmd === "runs" || cmd === "events") {
    const query = queryString({
      limit: getFlag(args, "--limit", "25"),
      cursor: getFlag(args, "--cursor"),
      env: getFlag(args, "--env"),
      ...(cmd === "runs" ? { status: getFlag(args, "--status"), functionId: getFlag(args, "--fn"), compact: "true" }
        : { name: getFlag(args, "--name") }),
    });
    const res = await listPage(`${baseUrl}/v1/${cmd}?${query}`);
    for (const r of res.data ?? []) {
      console.log(cmd === "runs"
        ? `${r.id}  ${r.status.padEnd(10)}  attempt=${r.attempt}/${r.maxAttempts}  ${r.functionId}${metadata(r)}`
        : `${r.id}  ${r.name.padEnd(32)}  ${JSON.stringify(r.data)}`);
    }
    if (res.nextCursor) console.error(`Next page: --cursor ${res.nextCursor}`);
    return;
  }
  if (cmd === "logs") {
    print(await logs(baseUrl, { runId: positional(), stepId: getFlag(args, "--step"), level: getFlag(args, "--level"),
      search: getFlag(args, "--search"), limit: getFlag(args, "--limit"), cursor: getFlag(args, "--cursor") }));
    return;
  }
  if (cmd === "tail") {
    const runId = getFlag(args, "--run");
    const functionId = getFlag(args, "--fn");
    if (runId && functionId) throw Error("Choose either --fn or --run");
    const cursors = new Map<string, string>();
    for (;;) {
      const runs = runId ? [{ id: runId }] : (await listPage(baseUrl + "/v1/runs?" +
        queryString({ functionId, compact: "true", limit: 25 }))).data;
      for (const { id } of runs) {
        let page;
        do {
          page = await logs(baseUrl, { runId: id, cursor: cursors.get(id), limit: 200 });
          if (page.nextCursor && page.nextCursor === cursors.get(id)) throw Error("Log cursor did not advance");
          for (const entry of page.logs) {
            console.log(JSON.stringify({ runId: id, ...entry }));
            cursors.set(id, entry.id);
          }
          if (page.nextCursor) cursors.set(id, page.nextCursor);
        } while (page.nextCursor);
      }
      for (const id of cursors.keys()) if (!runs.some((r: any) => r.id === id)) cursors.delete(id);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  if (cmd === "inspect") {
    const step = getFlag(args, "--step");
    print(await apiJson(baseUrl + runPath(positional(), step) + (!step && args.includes("--compact") ? "?compact=true" : "")));
    return;
  }
  if (cmd === "pause" || cmd === "resume" || cmd === "rewind") {
    const id = positional();
    const step = cmd === "rewind" && args[2] && !args[2].startsWith("--") ? args[2] : undefined;
    for (let i = step !== undefined ? 3 : 2; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json" && i === args.lastIndexOf(arg)) continue;
      if (arg === "--url" || arg === "--env" || (cmd === "rewind" && step === undefined && arg === "--step")) {
        getFlag(args, arg);
        i++;
      } else throw Error(`Invalid argument for vein ${cmd}: ${arg}`);
    }
    const request = controlRequest(cmd, id, getFlag(args, "--env"), step ?? getFlag(args, "--step"));
    const result = await executeControl(baseUrl, request);
    if (args.includes("--json")) print(result);
    else console.log(`${cmd === "rewind" ? "Requeued" : cmd === "pause" ? "Paused" : "Resumed"} ${id} in ${request.body.env}`);
    return;
  }
  if (cmd === "replay" || cmd === "cancel") {
    // Never let an unrecognized or missing scope become a global replay.
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (["--url", "--fn", "--env"].includes(arg)) {
        getFlag(args, arg);
        i++;
      } else if (arg === "--dry-run" && i === args.lastIndexOf(arg)) {
        continue;
      } else if (arg === "--failed" && cmd === "replay") {
        continue;
      } else if (i !== 1 || arg.startsWith("--") || hasFlag(args, "--failed") || hasFlag(args, "--fn")) {
        throw new Error(`Invalid argument for vein ${cmd}: ${arg}`);
      }
    }
    const functionId = getFlag(args, "--fn");
    if (cmd === "replay" ? hasFlag(args, "--failed") : !!functionId) {
      const action = cmd === "replay" ? "replay-failed" : "cancel-fn";
      print(await post(`/v1/${args.includes("--dry-run") ? "preview" : "bulk"}/${action}`, { functionId, env: getFlag(args, "--env") }));
    } else {
      if (hasFlag(args, "--dry-run")) throw Error("--dry-run requires a bulk action");
      if (hasFlag(args, "--env")) throw new Error("--env is supported only for bulk actions");
      print(await post(`/v1/runs/${encodeURIComponent(positional())}/${cmd}`));
    }
    return;
  }

  if (cmd === "init") {
    const target = args[1] ?? "vein.functions.ts";
    writeFileSync(
      target,
      `import { Inngest } from "@vein-dev/sdk";\n\nexport const vein = new Inngest({ id: "my-app" });\n\nexport const welcomeUser = vein.createFunction(\n  { id: "welcome-user", retries: 3 },\n  { event: "app/user.created" },\n  async ({ event, step }) => {\n    const user = await step.run("load-user", async () => ({\n      email: event.data.email,\n      welcomedAt: new Date().toISOString(),\n    }));\n    await step.sleep("onboarding-delay", "1h");\n    return { ok: true, user };\n  }\n);\n`
    );
    console.log(`Created ${target}`);
    return;
  }

  if (cmd === "doctor") {
    let bin = "";
    try {
      bin = await ensureEngineBinary();
    } catch (error) {
      console.error(String(error));
    }
    const binOk = existsSync(bin);
    let serverOk = false;
    try {
      await apiJson(baseUrl + "/health");
      serverOk = true;
    } catch {
      serverOk = false;
    }
    if (!binOk || !serverOk) process.exitCode = 1;
    console.log(
      JSON.stringify(
        {
          binary: { path: bin, exists: binOk },
          server: { url: baseUrl, reachable: serverOk },
        },
        null,
        2
      )
    );
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
