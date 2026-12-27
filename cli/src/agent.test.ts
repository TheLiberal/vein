import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRuns } from "./diff";

const temp = () => mkdtempSync(join(tmpdir(), "vein-agent-"));
async function command(
  home: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const proc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "cli.ts"), ...args],
    {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
}

test("installation previews, preserves unrelated JSONC and TOML, detects clients and is idempotent", async () => {
  const home = temp();
  try {
    mkdirSync(join(home, ".codex"));
    const toml = join(home, ".codex/config.toml");
    writeFileSync(toml, '# retained\nmodel = "local"\n');
    const json = join(home, ".claude.json");
    writeFileSync(json, '{"mcpServers":{"other":{"command":"secret"}}}');
    const args = ["mcp", "install", "--client", "all", "--skill"];
    const preview = await command(home, [...args, "--dry-run"]);
    expect(preview.code).toBe(0);
    expect(preview.out).not.toContain("secret");
    expect(existsSync(join(home, ".cursor"))).toBeFalse();
    expect((await command(home, args)).code).toBe(0);
    expect(readFileSync(toml, "utf8")).toContain("# retained");
    expect(readFileSync(toml, "utf8")).toContain("[mcp_servers.vein]");
    expect(JSON.parse(readFileSync(json, "utf8")).mcpServers).toEqual({
      other: { command: "secret" },
      vein: { command: "vein", args: ["mcp"] },
    });
    const skillPath = join(home, ".agents/skills/vein/SKILL.md");
    const skill = readFileSync(skillPath, "utf8");
    const reference = readFileSync(
      join(import.meta.dir, "../../docs-site/public/llms-full.txt"),
      "utf8",
    );
    const tools = [
      "vein_status",
      "vein_functions",
      "vein_events",
      "vein_runs",
      "vein_run",
      "vein_run_action",
      "vein_envs",
      "vein_realtime",
    ];
    for (const guide of [skill, reference]) {
      expect(
        [...guide.matchAll(/^- (vein_\w+) /gm)].map((match) => match[1]),
      ).toEqual(tools);
      for (const value of [
        "VEIN_API_KEY",
        "vein_ro_...",
        "vein_rw_...",
        "vein diff RUN_A RUN_B",
      ])
        expect(guide).toContain(value);
      expect(guide).not.toMatch(
        /vein_diff_runs|vein_diagnose_run|vein_list_runs|vein_inspect_run|dryRun|confirm\s*:/,
      );
    }
    const again = JSON.parse(
      (await command(home, ["mcp", "install", "--skill"])).out,
    );
    expect(again.files).toHaveLength(8);
    expect(again.files.every((f: any) => f.action === "unchanged")).toBeTrue();
    writeFileSync(skillPath, skill + "Custom guidance");
    expect((await command(home, args)).code).toBe(1);
    expect(readFileSync(skillPath, "utf8")).toBe(skill + "Custom guidance");
    writeFileSync(skillPath, skill);
    writeFileSync(json, "{invalid");
    expect((await command(home, args)).code).toBe(1);
    expect(readFileSync(json, "utf8")).toBe("{invalid");
    rmSync(json);
    symlinkSync(toml, json);
    expect((await command(home, args)).code).toBe(1);
  } finally {
    rmSync(home, { recursive: true });
  }
});

test("bounded run diff compares values, relative order, errors and trigger", () => {
  const a = {
    status: "FAILED",
    startedAtMs: 10,
    endedAtMs: 20,
    steps: { a: 1, b: 2, c: 3 },
    event: { name: "a" },
    error: "fail",
  };
  const b = {
    status: "DONE",
    startedAtMs: 20,
    endedAtMs: 25,
    steps: { b: 3, a: 1, d: 4 },
    event: { name: "b" },
  };
  expect(compareRuns(a, b)).toMatchObject({
    durationDeltaMs: -5,
    orderChanged: true,
    trigger: { before: '{"name":"a"}' },
    error: { after: "null" },
    steps: {
      added: { ids: ["d"] },
      removed: { ids: ["c"] },
      changed: { ids: ["b"] },
    },
  });
  const large = compareRuns(a, {
    ...b,
    event: "x".repeat(50000),
    steps: Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => ["\0".repeat(300) + i, i]),
    ),
  });
  expect(Buffer.byteLength(JSON.stringify(large, null, 2))).toBeLessThanOrEqual(
    8192,
  );
  expect(large.truncated).toBeTrue();
});

test("one-shot runner uses the project SDK for files and IDs", async () => {
  const home = temp();
  try {
    mkdirSync(join(home, "node_modules/@vein-dev"), { recursive: true });
    // Integration CI runs tests from source before building package artifacts.
    const sdk = join(home, "node_modules/@vein-dev/sdk");
    mkdirSync(sdk);
    writeFileSync(
      join(sdk, "index.js"),
      "export * from " +
        JSON.stringify(join(import.meta.dir, "../../sdk/src/index.ts")),
    );
    expect((await command(home, ["init"])).code).toBe(0);
    for (const target of ["vein.functions.ts", "welcome-user"]) {
      const result = await command(home, [
        "test",
        target,
        "--event",
        '{"email":"fixture"}',
      ]);
      expect(result.err).toBe("");
      expect(JSON.parse(result.out)).toMatchObject({
        functionId: "welcome-user",
        result: { user: { email: "fixture" } },
        sleeps: [{ id: "onboarding-delay" }],
      });
    }
    expect(
      (await command(home, ["test", "unknown", "--event", "{}"])).code,
    ).toBe(1);
  } finally {
    rmSync(home, { recursive: true });
  }
});

test("push requires a guard, checks sidecars and SHA, and verifies a receipt", async () => {
  const home = temp();
  let requests = 0;
  const retry = crypto.randomUUID();
  let hash = new Bun.CryptoHasher("sha256"),
    digest = "",
    received = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      requests++;
      const { pathname, searchParams: q } = new URL(req.url);
      const replace = q.get("replace") === "true";
      const tenant = replace ? "tenant" : "clone";
      if (pathname.endsWith("/prepare")) {
        if (q.get("operation") === retry) {
          received = 8 * 1024 * 1024;
          hash = new Bun.CryptoHasher("sha256").update(
            readFileSync(join(home, "copy.db")).subarray(0, received),
          );
          return Response.json({ tenant, limit: 500000000 });
        }
        received = 0;
        hash = new Bun.CryptoHasher("sha256");
        return Response.json({ tenant, limit: 500000000 });
      }
      expect(req.headers.get("x-vein-tenant-id")).toBe(tenant);
      if (pathname.endsWith("/activate"))
        return Response.json({ state: "active" });
      if (pathname.endsWith("/status"))
        return Response.json({
          offset: received,
          state:
            received < Number(q.get("bytes"))
              ? "uploading"
              : replace
                ? "active"
                : "paused",
          sha256: digest,
        });
      expect(pathname).toBe("/v1/snapshot/import");
      const chunk = await req.arrayBuffer();
      expect(chunk.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(Number(q.get("offset"))).toBe(received);
      received += chunk.byteLength;
      hash.update(chunk);
      if (received === Number(q.get("bytes"))) {
        digest = hash.digest("hex");
        expect(req.headers.get("x-vein-sha256")).toBe(digest);
      }
      return Response.json({ offset: received }, { status: 202 });
    },
  });
  try {
    const db = new Database(join(home, "copy.db"));
    db.run("create table runs(id text,fn_id,env,status,event_json,steps_json)");
    for (const table of "apps functions events function_events event_waiters cron_state throttle_buckets realtime_messages grouped_event_keys event_runs event_counter".split(
      " ",
    ))
      db.run("create table " + table + "(id)");
    db.run("insert into events values(zeroblob(34603008))");
    db.close();
    const push = (...flags: string[]) =>
      command(home, ["push", "--in", "copy.db", ...flags], {
        VEIN_CLOUD_URL: server.url.origin,
        VEIN_CLOUD_TOKEN: "owner",
        VEIN_TENANT_ID: "tenant",
      });
    expect((await push()).code).toBe(1);
    expect((await push("--confirm", "--dry-run")).code).toBe(1);
    expect((await push("--confirm", "--sha256", "bad")).code).toBe(1);
    const dry = await push("--dry-run");
    expect(dry.code).toBe(0);
    expect(requests).toBe(0);
    expect(
      (await push("--confirm", "--sha256", JSON.parse(dry.out).sha256)).code,
    ).toBe(0);
    expect(received).toBeGreaterThan(32 * 1024 * 1024);
    expect(requests).toBe(7);
    expect(JSON.parse((await push("--confirm", "--replace")).out).state).toBe(
      "active",
    );
    expect((await push("--confirm", "--operation", retry)).code).toBe(0);
    expect(requests).toBe(21);
    const activate = await command(home, ["push", "--activate", "--confirm"], {
      VEIN_CLOUD_URL: server.url.origin,
      VEIN_CLOUD_TOKEN: "owner",
      VEIN_TENANT_ID: "clone",
    });
    expect(JSON.parse(activate.out).state).toBe("active");
    writeFileSync(join(home, "copy.db-wal"), "pending");
    expect((await push("--confirm")).code).toBe(1);
    expect(requests).toBe(22);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true });
  }
}, 20000);
