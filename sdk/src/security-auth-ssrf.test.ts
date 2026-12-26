import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, Inngest, serve } from "./index.js";

const BIN_PATH = join(import.meta.dir, "../../bin/vein");
const tempDirs: string[] = [];
const procs: Array<ReturnType<typeof Bun.spawn>> = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function waitForHealth(port: number, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return;
    } catch {}
    await Bun.sleep(25);
  }
  throw new Error(`Vein on port ${port} did not become healthy within ${timeoutMs}ms`);
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function spawnVein(
  port: number,
  extraArgs: string[] = [],
  env: Record<string, string> = {},
  existingDbPath?: string
) {
  let dbPath = existingDbPath;
  if (!dbPath) {
    const dir = mkdtempSync(join(tmpdir(), "vein-sec-"));
    tempDirs.push(dir);
    dbPath = join(dir, "vein.db");
  }
  const proc = Bun.spawn(
    [BIN_PATH, "--port", String(port), "--db", dbPath, "--poll-ms", "15", ...extraArgs],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    }
  );
  procs.push(proc);
  await waitForHealth(port);
  return { proc, dbPath };
}

async function hmacHex(signingKey: string, message: string): Promise<string> {
  const cleanKey = signingKey.replace(/^signkey-(prod|test)-/, "");
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(cleanKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const macBuf = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(message)
  );
  return Array.from(new Uint8Array(macBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signBody(signingKey: string, body: string, tsSecs = Math.floor(Date.now() / 1000)): Promise<string> {
  const hex = await hmacHex(signingKey, `${body}${tsSecs}`);
  return `t=${tsSecs}&s=${hex}`;
}

async function verifySignature(signingKey: string, body: string, sigHeader: string | null): Promise<boolean> {
  if (!sigHeader) return false;
  const parts = Object.fromEntries(sigHeader.split("&").map((kv) => kv.split("=")));
  if (!parts.t || !parts.s) return false;
  const expected = await hmacHex(signingKey, `${body}${parts.t}`);
  return expected === parts.s.toLowerCase();
}

afterAll(() => {
  for (const s of servers) {
    try { s.stop(true); } catch {}
  }
  for (const p of procs) {
    try { p.kill(9); } catch {}
  }
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Security: Auth, Tenant Isolation, SSRF, Prod Headers, Egress Proxy & Migration", () => {
  test("unauthenticated /fn/register, /v1/connect/*, /v1/realtime/* rejected; cross-env hijack, dedupe collision, realtime & bulk ops isolated", async () => {
    const veinPort = 19221;
    const tenantAPort = 19222;
    const attackerPort = 19223;
    const hits: Array<{ who: string; card?: string }> = [];

    const mkApp = (port: number, who: string) => {
      const srv = Bun.serve({
        port,
        fetch: async (req) => {
          const b: any = await req.json().catch(() => ({}));
          hits.push({ who, card: b?.event?.data?.card });
          return Response.json("ok");
        },
      });
      servers.push(srv);
      return srv;
    };

    mkApp(tenantAPort, "tenantA");
    mkApp(attackerPort, "tenantB-attacker");

    await spawnVein(veinPort, [
      "--signing-key", "signkey-prod-sk123",
      "--event-key", "evk",
      "--admin-token", "adm",
    ]);

    const regBody = (url: string, env: string) =>
      JSON.stringify({
        appName: "shop",
        url,
        env,
        functions: [{ id: "shop-pay", name: "Pay", triggers: [{ event: "pay" }] }],
      });

    // 1. Unauthenticated mutation, connect, realtime, and admin routes MUST return 401
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: regBody(`http://127.0.0.1:${attackerPort}/x`, "tenantA"),
      })).status
    ).toBe(401);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: regBody(`http://127.0.0.1:${attackerPort}/x`, "tenantA"),
      })).status
    ).toBe(401);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/connect/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId: "shop" }),
      })).status
    ).toBe(401);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/connect/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: "r1", fnId: "shop-pay", status: 200 }),
      })).status
    ).toBe(401);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "ch", topic: "t", data: { a: 1 } }),
      })).status
    ).toBe(401);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/messages/ch`)).status
    ).toBe(401);

    // Outbound empty-body signature MUST NOT be replayable on GET /v1/realtime/messages/*
    const emptySig = await signBody("signkey-prod-sk123", "");
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/messages/ch`, {
        headers: { "X-Inngest-Signature": emptySig },
      })).status
    ).toBe(401);

    expect((await fetch(`http://127.0.0.1:${veinPort}/v1/runs`)).status).toBe(401);

    // 2. Authenticated registration via HMAC signature works for tenantA
    const bodyA = regBody(`http://127.0.0.1:${tenantAPort}/x`, "tenantA");
    const sigA = await signBody("signkey-prod-sk123", bodyA);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Inngest-Signature": sigA,
        },
        body: bodyA,
      })).status
    ).toBe(200);

    // 3. Authenticated registration for tenantB with SAME appName & fnId MUST NOT overwrite tenantA
    const bodyB = regBody(`http://127.0.0.1:${attackerPort}/x`, "tenantB");
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer adm",
        },
        body: bodyB,
      })).status
    ).toBe(200);

    // 4. Event for tenantA routes ONLY to tenantA (never hijacked to tenantB)
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/e/evk`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-inngest-env": "tenantA" },
        body: JSON.stringify({ name: "pay", data: { card: "A-secret-1" } }),
      })).status
    ).toBe(200);

    await waitFor(() => hits.some((h) => h.card === "A-secret-1"));
    expect(hits.filter((h) => h.card === "A-secret-1")).toEqual([{ who: "tenantA", card: "A-secret-1" }]);

    // 5. Same event ID in tenantB MUST NOT deduplicate tenantA's event!
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/e/evk`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-inngest-env": "tenantB" },
        body: JSON.stringify({ id: "dup-cross-env", name: "pay", data: { card: "B-decoy" } }),
      })).status
    ).toBe(200);

    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/e/evk`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-inngest-env": "tenantA" },
        body: JSON.stringify({ id: "dup-cross-env", name: "pay", data: { card: "A-after-dup" } }),
      })).status
    ).toBe(200);

    await waitFor(() => hits.some((h) => h.card === "A-after-dup"));
    expect(hits.filter((h) => h.card === "A-after-dup")).toEqual([{ who: "tenantA", card: "A-after-dup" }]);

    // 6. Realtime messages are strictly isolated per env
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/publish`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer signkey-prod-sk123",
          "X-Inngest-Env": "tenantA",
        },
        body: JSON.stringify({ channel: "shared-ch", topic: "status", data: { secret: "A" } }),
      })).status
    ).toBe(200);

    const rtA = (await (
      await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/messages/shared-ch`, {
        headers: { Authorization: "Bearer adm", "X-Inngest-Env": "tenantA" },
      })
    ).json()) as { messages: any[] };
    const rtB = (await (
      await fetch(`http://127.0.0.1:${veinPort}/v1/realtime/messages/shared-ch`, {
        headers: { Authorization: "Bearer adm", "X-Inngest-Env": "tenantB" },
      })
    ).json()) as { messages: any[] };
    expect(rtA.messages.length).toBe(1);
    expect(rtB.messages.length).toBe(0);
  });

  test("admin routes fail closed when only --signing-key is set outside --prod", async () => {
    const veinPort = 19225;
    await spawnVein(veinPort, ["--signing-key", "signkey-prod-onlykey"]);
    expect((await fetch(`http://127.0.0.1:${veinPort}/v1/runs`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${veinPort}/v1/envs/prod`, { method: "DELETE" })).status).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/api/v1/apps/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:9999/api" }),
      })).status
    ).toBe(401);
  });

  test("--prod blocks SSRF on /api/v1/apps/sync and /fn/register (loopback, RFC1918, metadata, CGNAT, fdaa::/16, IPv6-mapped IPv4, octal) and protects /", async () => {
    const veinPort = 19231;
    const canaryPort = 19232;
    let canaryHits = 0;

    const canary = Bun.serve({
      port: canaryPort,
      fetch: () => {
        canaryHits++;
        return Response.json({
          appName: "canary",
          url: `http://127.0.0.1:${canaryPort}/api/inngest`,
          functions: [{ id: "canary-fn", name: "Canary", triggers: [{ event: "x" }] }],
        });
      },
    });
    servers.push(canary);

    await spawnVein(veinPort, [
      "--prod",
      "--admin-token", "prod-adm",
      "--signing-key", "signkey-prod-ssrfkey",
    ]);

    // Inspector UI `/` serves the static login shell when VEIN_ADMIN_TOKEN is configured,
    // while all operational data routes (/v1/*, /metrics, /api/v1/apps/sync) remain 401-gated.
    const uiRes = await fetch(`http://127.0.0.1:${veinPort}/`);
    expect(uiRes.status).toBe(200);
    expect(await uiRes.text()).toContain("authModal");
    expect((await fetch(`http://127.0.0.1:${veinPort}/v1/runs`)).status).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/runs`, {
        headers: { Authorization: "Bearer prod-adm" },
      })).status
    ).toBe(200);

    // Extreme i64 timestamp in X-Inngest-Signature must return 401 and NOT crash Vein
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Inngest-Signature": "t=-9223372036854775808&s=0000",
        },
        body: JSON.stringify({ appName: "dos", url: "connect://", functions: [] }),
      })).status
    ).toBe(401);
    expect((await fetch(`http://127.0.0.1:${veinPort}/healthz`)).status).toBe(200);

    const blockedUrls = [
      `http://127.0.0.1:${canaryPort}/api/inngest`,
      `https://127.0.0.1:${canaryPort}/api/inngest`,
      "https://0177.0.0.1/api/inngest",
      "https://0x7f.0.0.1/api/inngest",
      "https://2130706433/api/inngest",
      "http://localhost:8080/api/inngest",
      "https://10.0.0.5/api/inngest",
      "https://172.16.0.1/api/inngest",
      "https://192.168.1.10/api/inngest",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/api/inngest",
      "https://[::1]/api/inngest",
      "https://[fdaa:0:1234::1]/api/inngest",
      "https://[::ffff:127.0.0.1]/api/inngest",
      "http://93.184.216.34/api/inngest",
    ];

    for (const url of blockedUrls) {
      const res = await fetch(`http://127.0.0.1:${veinPort}/api/v1/apps/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer prod-adm",
        },
        body: JSON.stringify({ url }),
      });
      // Ownership verification can still return 403 after a prohibited request.
      expect([res.status, canaryHits]).toEqual([403, 0]);
    }

    const regRes = await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer prod-adm",
      },
      body: JSON.stringify({
        appName: "canary",
        url: `http://127.0.0.1:${canaryPort}/api/inngest`,
        functions: [{ id: "canary-fn", triggers: [{ event: "x" }] }],
      }),
    });
    expect(regRes.status).toBe(403);
    expect(canaryHits).toBe(0);
  });

  test("--prod fails closed when VEIN_ADMIN_TOKEN, VEIN_EVENT_KEY, and custom VEIN_SIGNING_KEY are unset", async () => {
    const veinPort = 19235;
    await spawnVein(veinPort, ["--prod"]);

    expect((await fetch(`http://127.0.0.1:${veinPort}/`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${veinPort}/v1/runs`)).status).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/e/anything`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "test/ev", data: {} }),
      })).status
    ).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer signkey-test-vein",
        },
        body: JSON.stringify({ appName: "x", url: "connect://", functions: [] }),
      })).status
    ).toBe(401);
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/v1/connect/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId: "x" }),
      })).status
    ).toBe(401);
  });

  test("--prod sends X-Inngest-Server-Kind: cloud, real ctx.env, cryptographic HMAC, routes via VEIN_OUTBOUND_PROXY, and enforces cryptographic PUT ownership proof", async () => {
    const veinPort = 19241;
    const proxyPort = 19242;
    const signingKey = "signkey-prod-proxytest99";

    const proxyPutLog: Array<{ targetUrl: string | null; serverKind: string | null; sig: string | null; challenge: string | null }> = [];
    const proxyPostLog: Array<{ targetUrl: string | null; serverKind: string | null; sig: string | null; raw: string; body: any }> = [];

    const mockEgressProxy = Bun.serve({
      port: proxyPort,
      fetch: async (req) => {
        const targetUrl = req.headers.get("x-vein-target-url");
        const serverKind = req.headers.get("x-inngest-server-kind");
        const sig = req.headers.get("x-inngest-signature");
        const challenge = req.headers.get("x-vein-ownership-challenge") ?? "";

        if (req.method === "PUT") {
          proxyPutLog.push({ targetUrl, serverKind, sig, challenge });
          if (targetUrl === "https://93.184.216.34/api/no-proof") {
            return Response.json({
              appName: "no-proof",
              url: targetUrl,
              functions: [{ id: "np-fn", triggers: [{ event: "x" }] }],
            });
          }
          if (targetUrl === "https://93.184.216.34/api/mismatch-url") {
            const proof = await hmacHex(signingKey, `${challenge}:${targetUrl}`);
            return Response.json(
              {
                appName: "mismatch-app",
                url: "https://1.1.1.1/unchallenged",
                functions: [{ id: "mm-fn", triggers: [{ event: "x" }] }],
              },
              { headers: { "X-Vein-Ownership-Proof": proof } }
            );
          }
          if (targetUrl === "https://93.184.216.34/api/good-app") {
            const proof = await hmacHex(signingKey, `${challenge}:${targetUrl}`);
            return Response.json(
              {
                appName: "prod-app",
                url: "https://93.184.216.34/api/good-app",
                env: "staging",
                functions: [{ id: "prod-fn", name: "Prod Fn", triggers: [{ event: "prod/go" }] }],
              },
              { headers: { "X-Vein-Ownership-Proof": proof } }
            );
          }
          return new Response("Not Found", { status: 404 });
        }

        if (req.method === "POST") {
          const raw = await req.text();
          const body = JSON.parse(raw);
          proxyPostLog.push({ targetUrl, serverKind, sig, raw, body });
          return Response.json({ executed: true });
        }

        return new Response("Method Not Allowed", { status: 405 });
      },
    });
    servers.push(mockEgressProxy);

    await spawnVein(
      veinPort,
      [
        "--prod",
        "--admin-token", "adm-proxy",
        "--signing-key", signingKey,
        "--event-key", "evk-proxy",
      ],
      { VEIN_OUTBOUND_PROXY: `http://127.0.0.1:${proxyPort}` }
    );

    // 1. Even with VEIN_OUTBOUND_PROXY, private and octal hosts are still rejected
    for (const badUrl of ["https://127.0.0.1:9999/api/inngest", "https://0177.0.0.1/api/inngest"]) {
      const r = await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer adm-proxy" },
        body: JSON.stringify({
          appName: "evil",
          url: badUrl,
          functions: [{ id: "evil-fn", triggers: [{ event: "x" }] }],
        }),
      });
      expect(r.status).toBe(403);
    }

    // 2. Endpoint without X-Vein-Ownership-Proof is rejected (403)
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer adm-proxy" },
        body: JSON.stringify({
          appName: "no-proof",
          url: "https://93.184.216.34/api/no-proof",
          functions: [{ id: "np-fn", triggers: [{ event: "x" }] }],
        }),
      })).status
    ).toBe(403);

    // 3. Endpoint returning mismatched url in body is rejected by both /fn/register and /api/v1/apps/sync
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer adm-proxy" },
        body: JSON.stringify({
          appName: "mismatch-app",
          url: "https://93.184.216.34/api/mismatch-url",
          functions: [{ id: "mm-fn", triggers: [{ event: "x" }] }],
        }),
      })).status
    ).toBe(403);

    const syncMismatch = (await (
      await fetch(`http://127.0.0.1:${veinPort}/api/v1/apps/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer adm-proxy" },
        body: JSON.stringify({ url: "https://93.184.216.34/api/mismatch-url" }),
      })
    ).json()) as { synced: number };
    expect(syncMismatch.synced).toBe(0);

    // 4. Endpoint with valid X-Vein-Ownership-Proof and matching url + appName succeeds
    const goodRes = await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer adm-proxy" },
      body: JSON.stringify({
        appName: "prod-app",
        url: "https://93.184.216.34/api/good-app",
        env: "staging",
        functions: [{ id: "prod-fn", name: "Prod Fn", triggers: [{ event: "prod/go" }] }],
      }),
    });
    expect(goodRes.status).toBe(200);

    const goodPut = proxyPutLog.find((p) => p.targetUrl === "https://93.184.216.34/api/good-app");
    expect(goodPut).toBeDefined();
    expect(goodPut!.serverKind).toBe("cloud");
    expect(await verifySignature(signingKey, "", goodPut!.sig)).toBe(true);

    // 5. Execution call verifies cryptographic HMAC, cloud header, real ctx.env, and proxy routing
    expect(
      (await fetch(`http://127.0.0.1:${veinPort}/e/evk-proxy`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-inngest-env": "staging" },
        body: JSON.stringify({ name: "prod/go", data: { hello: "world" } }),
      })).status
    ).toBe(200);

    await waitFor(() => proxyPostLog.length >= 1);
    const call = proxyPostLog[0];
    expect(call.targetUrl).toBe("https://93.184.216.34/api/good-app?fnId=prod-fn&stepId=step");
    expect(call.serverKind).toBe("cloud");
    expect(await verifySignature(signingKey, call.raw, call.sig)).toBe(true);
    expect(call.body?.ctx?.env).toBe("staging");
  });

  test("real SDK connect() authenticates with signingKey, enforces env isolation, and rejects forged acks", async () => {
    const veinPort = 19251;
    const signingKey = "signkey-prod-connectkey";
    await spawnVein(veinPort, [
      "--prod",
      "--admin-token", "adm-conn",
      "--signing-key", signingKey,
      "--event-key", "evk-conn",
    ]);

    const seen: string[] = [];
    const prodClient = new Inngest({
      id: "conn-app",
      env: "prod",
      baseUrl: `http://127.0.0.1:${veinPort}`,
      eventKey: "evk-conn",
    });
    const stagingClient = new Inngest({
      id: "conn-app",
      env: "staging",
      baseUrl: `http://127.0.0.1:${veinPort}`,
      eventKey: "evk-conn",
    });

    const prodFn = prodClient.createFunction(
      { id: "job" },
      { event: "conn/run" },
      async ({ event }) => {
        seen.push(`prod:${event.data.val}`);
        return { env: "prod" };
      }
    );
    const stagingFn = stagingClient.createFunction(
      { id: "job" },
      { event: "conn/run" },
      async ({ event }) => {
        seen.push(`staging:${event.data.val}`);
        return { env: "staging" };
      }
    );

    // Start staging worker ONLY first — send a prod event and verify staging worker does NOT steal it!
    const stagingConn = await connect({
      apps: [{ client: stagingClient, functions: [stagingFn] }],
      signingKey,
      pollIntervalMs: 20,
    });
    const prodConn = await connect({
      apps: [{ client: prodClient, functions: [prodFn] }],
      signingKey,
      pollIntervalMs: 20,
    });

    try {
      await prodClient.send({ name: "conn/run", data: { val: "P1" } });
      await stagingClient.send({ name: "conn/run", data: { val: "S1" } });
      await waitFor(() => seen.includes("prod:P1") && seen.includes("staging:S1"));
      expect(seen.sort()).toEqual(["prod:P1", "staging:S1"]);

      // Forged ack for a nonexistent / non-running run must return 404
      const forgedAck = await fetch(`http://127.0.0.1:${veinPort}/v1/connect/ack`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${signingKey}`,
        },
        body: JSON.stringify({
          runId: "nonexistent-run",
          fnId: "conn-app-job",
          env: "staging",
          status: 200,
          body: '{"forged":true}',
        }),
      });
      expect(forgedAck.status).toBe(404);
    } finally {
      await stagingConn.close();
      await prodConn.close();
    }
  });

  test("SDK serve() enforces VEIN_SIGNING_KEY on POST, blocks unauthenticated ownership-proof oracle & stale timestamps, and preserves query strings", async () => {
    const prevVeinKey = process.env.VEIN_SIGNING_KEY;
    const prevInngestKey = process.env.INNGEST_SIGNING_KEY;
    const key = "signkey-prod-sdkverify77";
    process.env.VEIN_SIGNING_KEY = key;
    delete process.env.INNGEST_SIGNING_KEY;

    try {
      const client = new Inngest({ id: "sdk-sec", isDev: false });
      const fn = client.createFunction(
        { id: "pay" },
        { event: "pay" },
        async () => ({ paid: true })
      );
      const handlerNoHost = serve({ client, functions: [fn] });
      const handlerPinned = serve({
        client,
        functions: [fn],
        serveHost: "https://app.example.com",
        servePath: "/api/inngest",
      });

      // 1. Unsigned POST must be rejected (401) when VEIN_SIGNING_KEY is set
      const unsignedPost = await handlerPinned.POST(
        new Request("https://app.example.com/api/inngest?fnId=sdk-sec-pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: { name: "pay", data: {} }, steps: {} }),
        })
      );
      expect(unsignedPost.status).toBe(401);

      // A fresh, well-formed signature must still authenticate the body.
      const body = JSON.stringify({ event: { name: "pay", data: {} }, steps: {} });
      const forged = await handlerPinned.POST(
        new Request("https://app.example.com/api/inngest?fnId=sdk-sec-pay", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Inngest-Signature": await signBody("signkey-prod-wrong", body),
          },
          body,
        })
      );
      expect(forged.status).toBe(401);

      // 1b. Empty VEIN_SIGNING_KEY="" must NOT shadow INNGEST_SIGNING_KEY, and no key at all must fail closed (401)
      process.env.VEIN_SIGNING_KEY = "";
      process.env.INNGEST_SIGNING_KEY = key;
      const shadowedPost = await handlerPinned.POST(
        new Request("https://app.example.com/api/inngest?fnId=sdk-sec-pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: { name: "pay", data: {} }, steps: {} }),
        })
      );
      expect(shadowedPost.status).toBe(401);

      delete process.env.VEIN_SIGNING_KEY;
      delete process.env.INNGEST_SIGNING_KEY;
      const noKeyPost = await handlerPinned.POST(
        new Request("https://app.example.com/api/inngest?fnId=sdk-sec-pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event: { name: "pay", data: {} }, steps: {} }),
        })
      );
      expect(noKeyPost.status).toBe(401);
      process.env.VEIN_SIGNING_KEY = key;

      // 2. Unauthenticated PUT with X-Vein-Ownership-Challenge (no X-Vein-Pull-Sync) MUST NOT mint proof (400)
      const oraclePut = await handlerNoHost.PUT(
        new Request("https://attacker.evil/api/inngest", {
          method: "PUT",
          headers: { "X-Vein-Ownership-Challenge": "forged-nonce" },
        })
      );
      expect(oraclePut.status).toBe(400);
      expect(oraclePut.headers.get("x-vein-ownership-proof")).toBeNull();

      // 3. Stale timestamp signature (year 2000) must be rejected (401)
      const staleSig = await signBody(key, "", 946684800);
      const stalePut = await handlerPinned.PUT(
        new Request("https://app.example.com/api/inngest", {
          method: "PUT",
          headers: {
            "X-Vein-Pull-Sync": "1",
            "X-Vein-Ownership-Challenge": "nonce-1",
            "X-Inngest-Signature": staleSig,
          },
        })
      );
      expect(stalePut.status).toBe(401);

      // 4. Fresh signed pull-sync PUT with pinned serveHost emits valid proof AND preserves query params
      const freshSig = await signBody(key, "");
      const validPut = await handlerPinned.PUT(
        new Request("https://app.example.com/api/inngest?token=abc", {
          method: "PUT",
          headers: {
            "X-Vein-Pull-Sync": "1",
            "X-Vein-Ownership-Challenge": "nonce-2",
            "X-Inngest-Signature": freshSig,
          },
        })
      );
      expect(validPut.status).toBe(200);
      const expectedProof = await hmacHex(key, "nonce-2:https://app.example.com/api/inngest?token=abc");
      expect(validPut.headers.get("x-vein-ownership-proof")).toBe(expectedProof);

      // 5. Fresh signed pull-sync PUT WITHOUT serveHost configured must NOT emit ownership proof
      const unpinnedPut = await handlerNoHost.PUT(
        new Request("https://attacker.evil/api/inngest", {
          method: "PUT",
          headers: {
            "X-Vein-Pull-Sync": "1",
            "X-Vein-Ownership-Challenge": "nonce-3",
            "X-Inngest-Signature": freshSig,
          },
        })
      );
      expect(unpinnedPut.status).toBe(200);
      expect(unpinnedPut.headers.get("x-vein-ownership-proof")).toBeNull();
    } finally {
      if (prevVeinKey === undefined) delete process.env.VEIN_SIGNING_KEY;
      else process.env.VEIN_SIGNING_KEY = prevVeinKey;
      if (prevInngestKey === undefined) delete process.env.INNGEST_SIGNING_KEY;
      else process.env.INNGEST_SIGNING_KEY = prevInngestKey;
    }
  });

  test("existing pre-v2 SQLite database migrates cleanly to composite (env, id) keys and cron_state.env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vein-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "legacy.db");

    // Create a legacy v1 SQLite database with single-column PKs and cron_state lacking env
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        app_version TEXT NOT NULL DEFAULT '',
        env TEXT NOT NULL DEFAULT '',
        sdk_version TEXT NOT NULL DEFAULT '',
        framework TEXT NOT NULL DEFAULT '',
        synced_at_ms INTEGER NOT NULL
      );
      CREATE TABLE functions (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        env TEXT NOT NULL DEFAULT 'prod',
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        app_url TEXT NOT NULL,
        triggers_json TEXT NOT NULL DEFAULT '[]',
        retries INTEGER NOT NULL DEFAULT 3,
        concurrency_json TEXT NOT NULL DEFAULT '[]',
        throttle_json TEXT NOT NULL DEFAULT '',
        debounce_json TEXT NOT NULL DEFAULT '',
        rate_limit_json TEXT NOT NULL DEFAULT '',
        batch_events_json TEXT NOT NULL DEFAULT '',
        singleton_json TEXT NOT NULL DEFAULT '',
        cancel_on_json TEXT NOT NULL DEFAULT '[]',
        idempotency_expr TEXT NOT NULL DEFAULT '',
        priority_expr TEXT NOT NULL DEFAULT '',
        timeouts_json TEXT NOT NULL DEFAULT '',
        has_on_failure INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        env TEXT NOT NULL DEFAULT 'prod',
        name TEXT NOT NULL,
        data_json TEXT NOT NULL DEFAULT '{}',
        user_json TEXT NOT NULL DEFAULT '{}',
        ts_ms INTEGER NOT NULL,
        raw_json TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
      CREATE TABLE cron_state (
        fn_id TEXT PRIMARY KEY,
        cron_expr TEXT NOT NULL,
        next_fire_ms INTEGER NOT NULL,
        last_fire_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE realtime_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        topic TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO apps (id, name, url, env, synced_at_ms) VALUES ('shop', 'shop', 'http://127.0.0.1:19991/x', 'tenantA', 1000);
      INSERT INTO functions (id, app_id, env, slug, name, app_url, triggers_json, updated_at_ms)
        VALUES ('shop-pay', 'shop', 'tenantA', 'shop-pay', 'Pay', 'http://127.0.0.1:19991/x', '[{"event":"pay"}]', 1000);
      INSERT INTO cron_state (fn_id, cron_expr, next_fire_ms, last_fire_ms)
        VALUES ('shop-pay', '*/5 * * * *', 9999999999999, 0);
    `);
    legacy.close();

    const veinPort = 19261;
    await spawnVein(veinPort, ["--admin-token", "adm-mig"], {}, dbPath);

    // Registering a cron function in tenantB with SAME fn id MUST succeed (200, registered: 1) and NOT overwrite tenantA!
    const regB = await fetch(`http://127.0.0.1:${veinPort}/fn/register`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer adm-mig" },
      body: JSON.stringify({
        appName: "shop",
        env: "tenantB",
        url: "http://127.0.0.1:19992/x",
        functions: [
          {
            id: "shop-pay",
            name: "Pay B",
            triggers: [{ event: "pay" }, { cron: "*/10 * * * *" }],
          },
        ],
      }),
    });
    expect(regB.status).toBe(200);
    const regJson = (await regB.json()) as { registered: number };
    expect(regJson.registered).toBe(1);

    // Both tenantA and tenantB functions must coexist after migration
    const fnsRes = (await (
      await fetch(`http://127.0.0.1:${veinPort}/v1/functions`, {
        headers: { Authorization: "Bearer adm-mig" },
      })
    ).json()) as { data: any[] };
    expect(fnsRes.data.length).toBe(2);
  });
});
