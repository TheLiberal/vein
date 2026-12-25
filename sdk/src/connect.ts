import type { Inngest } from "./client.js";
import type { InngestFunction } from "./function.js";
import { _INTERNAL_CONNECT_DISPATCH, createServeHandler } from "./serve.js";

export interface ConnectAppConfig {
  client: Inngest.Any;
  functions: readonly InngestFunction.Any[];
}

export interface ConnectOptions {
  apps: ConnectAppConfig[];
  /** Base URL of the Vein engine (defaults to client.getBaseUrl()). */
  baseUrl?: string;
  /** Signing key for authenticating connect registration/poll/ack (env: VEIN_SIGNING_KEY / INNGEST_SIGNING_KEY). */
  signingKey?: string;
  /** Admin token for authenticating connect registration/poll/ack (env: VEIN_ADMIN_TOKEN). */
  adminToken?: string;
  /** Max concurrent executions pulled per poll (default 16). */
  maxWorkerConcurrency?: number;
  /** Idle poll interval in ms (default 50). */
  pollIntervalMs?: number;
}

export interface WorkerConnection {
  close(): Promise<void>;
  readonly state: "ACTIVE" | "CLOSED";
}

/**
 * Persistent outbound worker connection (`connect()`).
 * Ideal for Docker, Fly.io, ECS, and private VPC workers with NO public HTTP endpoint.
 * Registers functions with `url: "connect://"`, pulls ready runs from Vein, executes them
 * locally with full durable step + middleware support, and acknowledges results back to Vein.
 */
export async function connect(opts: ConnectOptions): Promise<WorkerConnection> {
  if (!opts.apps.length) {
    throw new Error("connect() requires at least one app");
  }
  const baseUrl = (opts.baseUrl ?? opts.apps[0].client.getBaseUrl()).replace(/\/$/, "");
  const limit = opts.maxWorkerConcurrency ?? 16;
  const pollMs = opts.pollIntervalMs ?? 50;
  const procEnv: Record<string, string | undefined> | undefined = (globalThis as any).process?.env;
  const nonEmpty = (v: string | undefined) => (v && v.length > 0 ? v : undefined);
  const adminToken = nonEmpty(opts.adminToken) ?? nonEmpty(procEnv?.VEIN_ADMIN_TOKEN) ?? "";
  const signingKey =
    nonEmpty(opts.signingKey) ?? nonEmpty(procEnv?.VEIN_SIGNING_KEY) ?? nonEmpty(procEnv?.INNGEST_SIGNING_KEY) ?? "";
  const authHeaders: Record<string, string> = {};
  if (adminToken) {
    authHeaders["Authorization"] = `Bearer ${adminToken}`;
  } else if (signingKey) {
    authHeaders["Authorization"] = `Bearer ${signingKey}`;
  }

  // Register every app with url: "connect://"
  const appEntries = opts.apps.map((app) => ({
    app,
    env: app.client.env || "prod",
    handler: createServeHandler({
      client: app.client,
      functions: app.functions,
      [_INTERNAL_CONNECT_DISPATCH]: true,
    }),
  }));

  for (const { app, env } of appEntries) {
    const payload = {
      appName: app.client.id,
      url: "connect://",
      appVersion: app.client.appVersion ?? "",
      env,
      framework: "vein-connect",
      sdk: "vein:v0.3.0",
      deployType: "connect",
      functions: app.functions.map((fn) => fn.getConfig(app.client.id, "connect://")),
    };
    const res = await globalThis.fetch(`${baseUrl}/fn/register`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Inngest-Env": env,
        ...authHeaders,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Vein connect() registration failed (${res.status})`);
    }
  }

  let closed = false;

  const loop = (async () => {
    while (!closed) {
      let ranAny = false;
      for (const { app, env, handler } of appEntries) {
        if (closed) break;
        try {
          const pollRes = await globalThis.fetch(`${baseUrl}/v1/connect/poll`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Inngest-Env": env,
              ...authHeaders,
            },
            body: JSON.stringify({ appId: app.client.id, env, limit, protocolVersion: 2 }),
          });
          if (!pollRes.ok) continue;
          const { runs } = (await pollRes.json()) as {
            runs: Array<{ runId: string; fnId: string; claimGen?: number; payload: any }>;
          };
          if (!runs || runs.length === 0) continue;
          ranAny = true;

          await Promise.all(
            runs.map(async (item) => {
              const req = new Request(
                `http://connect.local/?fnId=${encodeURIComponent(item.fnId)}&stepId=step`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "X-Inngest-Run-Id": item.runId,
                    "X-Inngest-Attempt": String(item.payload?.ctx?.attempt ?? 0),
                    "X-Inngest-Max-Attempts": String(item.payload?.ctx?.max_attempts ?? 4),
                  },
                  body: JSON.stringify(item.payload),
                }
              );
              const resp = await handler.POST(req);
              const respBody = await resp.text();
              await globalThis.fetch(`${baseUrl}/v1/connect/ack`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Inngest-Env": env,
                  ...authHeaders,
                },
                body: JSON.stringify({
                  runId: item.runId,
                  fnId: item.fnId,
                  env,
                  claimGen: item.claimGen ?? 0,
                  status: resp.status,
                  body: respBody,
                  noRetry: resp.headers.get("x-inngest-no-retry") === "true",
                  attempt: item.payload?.ctx?.attempt ?? 0,
                  maxAttempts: item.payload?.ctx?.max_attempts ?? 4,
                }),
              });
            })
          );
        } catch {
          // Transient poll error; retry on next tick
        }
      }
      if (!ranAny && !closed) {
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
  })();

  return {
    get state() {
      return closed ? "CLOSED" : "ACTIVE";
    },
    async close() {
      closed = true;
      await loop;
    },
  };
}
