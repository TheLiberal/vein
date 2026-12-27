import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const cli = [process.execPath, join(import.meta.dir, "cli.ts")];

test("all HTTP commands send admin auth and exit nonzero on errors", async () => {
  const received: string[] = [];
  const server = Bun.serve({ port: 0, fetch(req) {
    received.push(req.headers.get("authorization") ?? "");
    return Response.json({ error: "denied" }, { status: 403 });
  } });
  try {
    for (const command of ["status", "doctor", "sync http://localhost", "send test", "functions", "runs", "events", "inspect x", "pause fn", "resume fn", "rewind run --step s", "cancel x", "cancel --fn x", "replay x", "replay --failed"]) {
      const proc = Bun.spawn([...cli, ...command.split(" ")], {
        env: { ...process.env, VEIN_ADMIN_TOKEN: "test", VEIN_BASE_URL: server.url.href },
        stdout: "pipe", stderr: "pipe",
      });
      expect(await proc.exited).toBe(1);
      expect(received.pop()).toBe("Bearer test");
    }
  } finally { server.stop(true); }
}, 15000);

test("start rejects missing and test signing keys", async () => {
  for (const key of ["", " ", "signkey-test-vein", "signkey-prod-vein", "vein", "signkey-prod-", "signkey-test-", "signkey-prod-  "]) {
    const proc = Bun.spawn([...cli, "start"], {
      env: { ...process.env, VEIN_SIGNING_KEY: key, INNGEST_SIGNING_KEY: "", VEIN_BIN: "/usr/bin/true" }, stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("VEIN_SIGNING_KEY");
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`start forwards ${signal} and keeps secrets out of child argv`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "vein-signals-"));
    const bin = join(dir, "test-engine");
    const log = join(dir, "log");
    writeFileSync(bin, `#!/bin/sh
trap 'echo INT >> "$LOG"; exit 0' INT
trap 'echo TERM >> "$LOG"; exit 0' TERM
echo "$VEIN_SIGNING_KEY" > "$LOG"
echo "$@" >> "$LOG"
while true; do sleep 0.05; done
`, { mode: 0o755 });
    const proc = Bun.spawn([...cli, "start"], {
      env: { ...process.env, LOG: log, VEIN_SIGNING_KEY: "signkey-prod-private", VEIN_BIN: bin }, stderr: "pipe",
    });
    try {
      for (let i = 0; i < 100 && !existsSync(log); i++) await Bun.sleep(20);
      expect(existsSync(log)).toBe(true);
      proc.kill(signal);
      expect(await proc.exited).toBe(signal === "SIGINT" ? 130 : 143);
      const [key, argv, caught] = readFileSync(log, "utf8").split("\n");
      expect(key).toBe("signkey-prod-private");
      expect(argv).toContain("--prod");
      expect(argv).not.toContain("private");
      expect(caught).toBe(signal.slice(3));
    } finally {
      if (proc.exitCode === null) proc.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("stdio cancellation interrupts a wait even in the same input chunk, without a late response", async () => {
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ status: "WAITING" }) });
  const proc = Bun.spawn([...cli, "mcp", "--url", server.url.href], { stdin: "pipe", stdout: "pipe" });
  try {
    proc.stdin.write([
      { id: 1, method: "tools/call", params: { name: "vein_wait_for_run", arguments: { runId: "x", timeoutMs: 1200 } } },
      { method: "notifications/cancelled", params: { requestId: 1 } },
      { id: 2, method: "ping" },
    ].map(req => JSON.stringify({ jsonrpc: "2.0", ...req }) + "\n").join(""));
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(await new Response(proc.stdout).text())).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  } finally { server.stop(true); }
});

test("single-run actions reject --env and malformed bulk scope before HTTP", async () => {
  let requests = 0;
  const server = Bun.serve({ port: 0, fetch() { requests++; return Response.json({}); } });
  try {
    for (const cmd of ["cancel id --env other", "replay id --env other", "replay --failed --fn", "replay --failed --fn=other"]) {
      const proc = Bun.spawn([...cli, ...cmd.split(" "), "--url", server.url.href], { stderr: "pipe" });
      expect(await proc.exited).toBe(1);
    }
    expect(requests).toBe(0);
  } finally { server.stop(true); }
});

test("functions CLI prints the requested page with scheduling fields and a continuation", async () => {
  const data = ["first", "second", "third"].map(id => ({
    id, retries: 1, triggers: [], env: "dev", throttle: { limit: 3 }, hasOnFailure: false,
  }));
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ data }) });
  try {
    const proc = Bun.spawn([...cli, "functions", "--url", server.url.href, "--limit", "1", "--cursor", "1"],
      { stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(output.trim().split("\n")).toHaveLength(1);
    expect(output).toStartWith("second");
    expect(output).toContain('throttle={"limit":3}');
    expect(output).toContain("hasOnFailure=false");
    expect(await new Response(proc.stderr).text()).toContain("--cursor 2");
  } finally { server.stop(true); }
});

test("send passes the requested branch environment to ingest", async () => {
  const server = Bun.serve({ port: 0, fetch: req => Response.json({ env: req.headers.get("x-inngest-env") }) });
  try {
    const proc = Bun.spawn([...cli, "send", "go", "--env", "preview", "--url", server.url.href], { stdout: "pipe" });
    expect(await new Response(proc.stdout).json()).toEqual({ env: "preview" });
    expect(await proc.exited).toBe(0);
  } finally { server.stop(true); }
});

test("send and functions reject unknown flags before HTTP", async () => {
  let hits = 0;
  const server = Bun.serve({ port: 0, fetch() { hits++; return Response.json({ data: [] }); } });
  try {
    for (const args of [["send", "go", "--evn", "preview"], ["functions", "--compact"], ["functions", "--limit", "1e1"]]) {
      const proc = Bun.spawn([...cli, ...args, "--url", server.url.href], { stderr: "pipe" });
      expect(await proc.exited).toBe(1);
    }
    expect(hits).toBe(0);
  } finally { server.stop(true); }
});
