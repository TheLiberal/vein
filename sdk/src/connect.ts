import type { Inngest } from "./client.js";
import type { InngestFunction } from "./function.js";
import { createServeHandler } from "./serve.js";

export interface ConnectAppConfig {
  client: Inngest.Any;
  functions: readonly InngestFunction.Any[];
}

export interface ConnectOptions {
  apps: ConnectAppConfig[];
  /** Base URL of the Vein engine (defaults to client.getBaseUrl()). */
  baseUrl?: string;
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

  // Register every app with url: "connect://"
  const appEntries = opts.apps.map((app) => ({
    app,
    handler: createServeHandler({ client: app.client, functions: app.functions }),
  }));

  for (const { app } of appEntries) {
    const payload = {
      appName: app.client.id,
      url: "connect://",
      appVersion: app.client.appVersion ?? "",
      env: app.client.env ?? "prod",
      framework: "vein-connect",
      sdk: "vein:v0.3.0",
      deployType: "connect",
      functions: app.functions.map((fn) => fn.getConfig(app.client.id, "connect://")),
    };
    const res = await globalThis.fetch(`${baseUrl}/fn/register`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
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
      for (const { app, handler } of appEntries) {
        if (closed) break;
        try {
          const pollRes = await globalThis.fetch(`${baseUrl}/v1/connect/poll`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ appId: app.client.id, limit, supportsLeaseToken: true }),
          });
          if (!pollRes.ok) continue;
          const { runs } = (await pollRes.json()) as {
            runs: Array<{ runId: string; fnId: string; leaseToken?: number; payload: any }>;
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
              const noRetryHdr = resp.headers.get("x-inngest-no-retry");
              const noRetry =
                noRetryHdr === "true"
                  ? true
                  : noRetryHdr === "false"
                    ? false
                    : undefined;
              const retryAfter = resp.headers.get("retry-after") ?? undefined;
              const ackBody = JSON.stringify({
                runId: item.runId,
                fnId: item.fnId,
                leaseToken: item.leaseToken,
                status: resp.status,
                body: respBody,
                noRetry,
                retryAfter,
                attempt: item.payload?.ctx?.attempt ?? 0,
                maxAttempts: item.payload?.ctx?.max_attempts ?? 4,
              });
              for (let ackAttempt = 0; ackAttempt < 5; ackAttempt++) {
                try {
                  const ackRes = await globalThis.fetch(`${baseUrl}/v1/connect/ack`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: ackBody,
                  });
                  if (ackRes.ok || ackRes.status === 409) break;
                } catch {
                  // Engine may be restarting; retry ack briefly before giving up
                }
                if (ackAttempt < 4) {
                  await new Promise((r) => setTimeout(r, 200 * (ackAttempt + 1)));
                }
              }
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
