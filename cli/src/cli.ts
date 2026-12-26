#!/usr/bin/env node
import { parseArgs } from "node:util";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform, arch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runMcpStdioServer } from "./mcp.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_VERSION = "0.4.2";
const REPO = "TheLiberal/vein";
const DEFAULT_URL = process.env.VEIN_BASE_URL || process.env.INNGEST_BASE_URL || "http://127.0.0.1:8288";

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (process.env.VEIN_ADMIN_TOKEN) {
    headers["Authorization"] = `Bearer ${process.env.VEIN_ADMIN_TOKEN}`;
  }
  return headers;
}

function getFlag(args: string[], name: string, fallback?: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

async function ensureEngineBinary(): Promise<string> {
  if (process.env.VEIN_BIN !== undefined) {
    const configured = resolve(process.env.VEIN_BIN);
    try {
      if (!statSync(configured).isFile()) throw new Error("Not a file");
      accessSync(configured, constants.X_OK);
    } catch {
      throw new Error(`VEIN_BIN must point to an executable file: ${configured}`);
    }
    return configured;
  }
  const cacheDir = join(homedir(), ".cache", "vein", `v${CLI_VERSION}`);
  const cachedBin = join(cacheDir, "vein");
  const candidates = [
    resolve(__dirname, "../../bin/vein"),
    resolve(__dirname, "../bin/vein"),
    cachedBin,
    join(homedir(), ".local", "bin", "vein"),
    "/usr/local/bin/vein",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }

  const osMap: Record<string, string> = { linux: "linux", darwin: "darwin" };
  const archMap: Record<string, string> = { x64: "x86_64", arm64: "arm64" };
  const osName = osMap[platform()];
  const archName = archMap[arch()];
  if (!osName || !archName) {
    throw new Error(`No prebuilt Vein binary for ${platform()}/${arch()}. Set VEIN_BIN or build from source.`);
  }

  const asset = `vein-${osName}-${archName}.tar.gz`;
  const base = `https://github.com/${REPO}/releases/download/v${CLI_VERSION}`;
  console.error(`\x1b[31m●\x1b[0m Downloading Vein v${CLI_VERSION} (${osName}/${archName})...`);
  const [tarRes, sumRes] = await Promise.all([
    fetch(`${base}/${asset}`),
    fetch(`${base}/checksums.txt`),
  ]);
  if (!tarRes.ok || !sumRes.ok) {
    throw new Error(`Failed to download ${base}/${asset} (HTTP ${tarRes.status}). Build locally or set VEIN_BIN.`);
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

  mkdirSync(cacheDir, { recursive: true });
  const tarPath = join(cacheDir, asset);
  writeFileSync(tarPath, tarBuf);
  execFileSync("tar", ["-xzf", tarPath, "-C", cacheDir]);
  chmodSync(cachedBin, 0o755);
  return cachedBin;
}

function printHelp() {
  console.log(`
  VEIN CLI v${CLI_VERSION} — Zero-GC Durable Execution (Blood Engine)

  Usage:
    vein dev [--port 8288] [--db vein.db] [--app http://localhost:3000/api/inngest]
    vein start [--port 8288] [--db /data/vein.db] [--signing-key KEY]
    vein mcp [--url http://127.0.0.1:8288]         Start MCP stdio server for AI agents
    vein status [--url URL]                         Show engine health & run metrics
    vein sync <appUrl> [--url URL]                  Pull-sync an app endpoint
    vein send <eventName> [jsonData] [--id ID]      Emit an event
    vein functions [--url URL]                      List registered functions
    vein runs [--status STATUS] [--fn ID]           List recent runs
    vein inspect <runId>                            Show full step trace for a run
    vein replay <runId | --failed [--fn ID]>        Replay a run or bulk-replay DLQ
    vein cancel <runId | --fn ID>                   Cancel a run or all runs of a fn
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

  if (cmd === "mcp") {
    await runMcpStdioServer(baseUrl);
    return;
  }

  if (cmd === "dev" || cmd === "start") {
    const bin = await ensureEngineBinary();
    const port = getFlag(args, "--port", process.env.VEIN_PORT ?? "8288")!;
    const db = getFlag(args, "--db", process.env.VEIN_DB ?? (cmd === "dev" ? ".vein-dev.db" : "vein.db"))!;
    const pollMs = getFlag(args, "--poll-ms", process.env.VEIN_POLL_MS ?? "20")!;
    const signingKey = getFlag(args, "--signing-key");
    const appUrl = getFlag(args, "--app", process.env.VEIN_APP_URL);
    const spawnArgs = ["--port", port, "--db", db, "--poll-ms", pollMs];
    if (cmd === "start") spawnArgs.push("--sync-mode", "full");
    if (appUrl) spawnArgs.push("--app-url", appUrl);

    console.error(`\x1b[31m●\x1b[0m Starting Vein (${cmd}) -> http://127.0.0.1:${port}`);
    console.error(`  Inspector UI : http://127.0.0.1:${port}/`);
    console.error(`  MCP Server   : vein mcp --url http://127.0.0.1:${port}`);
    const child = spawn(bin, spawnArgs, {
      stdio: "inherit",
      env: signingKey === undefined ? process.env : { ...process.env, VEIN_SIGNING_KEY: signingKey },
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  if (cmd === "status") {
    const res = (await fetch(`${baseUrl}/health`).then((r) => r.json())) as any;
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "sync") {
    const appUrl = args[1];
    if (!appUrl) {
      console.error("Usage: vein sync <appUrl>");
      process.exit(1);
    }
    const res = await fetch(`${baseUrl}/api/v1/apps/sync`, {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ url: appUrl }),
    }).then((r) => r.json());
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "send") {
    const name = args[1];
    if (!name) {
      console.error("Usage: vein send <eventName> [jsonData]");
      process.exit(1);
    }
    const rawData = args[2] && !args[2].startsWith("--") ? args[2] : "{}";
    const id = getFlag(args, "--id");
    const eventKey = process.env.VEIN_EVENT_KEY || process.env.INNGEST_EVENT_KEY || "cli";
    const res = await fetch(`${baseUrl}/e/${encodeURIComponent(eventKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, data: JSON.parse(rawData), ...(id ? { id } : {}) }),
    }).then((r) => r.json());
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "functions") {
    const resp = await fetch(`${baseUrl}/v1/functions`, { headers: adminHeaders() });
    const res = (await resp.json()) as { data: any[] };
    if (!resp.ok) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(1);
    }
    for (const f of res.data ?? []) {
      console.log(`${f.id.padEnd(42)} retries=${f.retries} triggers=${JSON.stringify(f.triggers)}`);
    }
    return;
  }

  if (cmd === "runs") {
    const status = getFlag(args, "--status");
    const fn = getFlag(args, "--fn");
    const limit = Number(getFlag(args, "--limit", "25"));
    const resp = await fetch(`${baseUrl}/v1/runs`, { headers: adminHeaders() });
    const res = (await resp.json()) as { data: any[] };
    if (!resp.ok) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(1);
    }
    let list = res.data ?? [];
    if (status) list = list.filter((r) => r.status === status);
    if (fn) list = list.filter((r) => r.functionId.includes(fn));
    for (const r of list.slice(0, limit)) {
      console.log(`${r.id}  ${r.status.padEnd(10)}  attempt=${r.attempt}/${r.maxAttempts}  ${r.functionId}`);
    }
    return;
  }

  if (cmd === "inspect") {
    const runId = args[1];
    if (!runId) {
      console.error("Usage: vein inspect <runId>");
      process.exit(1);
    }
    const resp = await fetch(`${baseUrl}/v1/runs/${encodeURIComponent(runId)}`, {
      headers: adminHeaders(),
    });
    const res = await resp.json();
    console.log(JSON.stringify(res, null, 2));
    if (!resp.ok) process.exit(1);
    return;
  }

  if (cmd === "replay" || cmd === "cancel") {
    const { values, positionals, tokens } = parseArgs({
      args: args.slice(1),
      options: {
        failed: { type: "boolean" },
        fn: { type: "string" },
        env: { type: "string" },
        url: { type: "string" },
      },
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name) || (token.value !== undefined && !token.value.trim())) {
        throw new Error(`Invalid or repeated --${token.name}`);
      }
      seen.add(token.name);
    }
    const bulk = cmd === "replay" ? values.failed : values.fn !== undefined;
    if ((cmd === "cancel" && values.failed) ||
        (bulk ? positionals.length > 0 : positionals.length !== 1 || !positionals[0]?.trim() ||
          values.env !== undefined || values.fn !== undefined)) {
      throw new Error("Specify a single run ID or a bulk operation (replay --failed or cancel --fn ID)");
    }
    const target = (values.url ?? DEFAULT_URL).replace(/\/$/, "");
    const path = bulk
      ? `scoped/runs/${cmd === "replay" ? "replay-failed" : "cancel-fn"}`
      : `runs/${encodeURIComponent(positionals[0]!)}/${cmd}`;
    const resp = await fetch(`${target}/v1/${path}`, {
      method: "POST",
      headers: adminHeaders(bulk ? { "Content-Type": "application/json" } : {}),
      body: bulk ? JSON.stringify({ functionId: values.fn ?? "", env: values.env ?? "prod" }) : undefined,
    });
    console.log(JSON.stringify(await resp.json(), null, 2));
    if (!resp.ok) process.exit(1);
    return;
  }

  if (cmd === "events") {
    const limit = Number(getFlag(args, "--limit", "25"));
    const resp = await fetch(`${baseUrl}/v1/events`, { headers: adminHeaders() });
    const res = (await resp.json()) as { data: any[] };
    if (!resp.ok) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(1);
    }
    for (const e of (res.data ?? []).slice(0, limit)) {
      console.log(`${e.id}  ${e.name.padEnd(32)}  ${JSON.stringify(e.data)}`);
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
    } catch {
      bin = "not found (will auto-download on vein dev)";
    }
    const binOk = existsSync(bin);
    let serverOk = false;
    try {
      const r = await fetch(`${baseUrl}/health`);
      serverOk = r.ok;
    } catch {
      serverOk = false;
    }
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
