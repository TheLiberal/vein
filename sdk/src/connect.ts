import { SDK_HEADER } from "./version.js";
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
  /** Max concurrent executions pulled per poll, 1–100 (default 16). */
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
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("maxWorkerConcurrency must be an integer from 1 to 100");
  }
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
      sdk: SDK_HEADER,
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
  let closeDeadline: number | null = null;

  const failedPolls = new Set<ConnectAppConfig>();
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
            body: JSON.stringify({
              appId: app.client.id,
              env,
              limit,
              protocolVersion: 2,
              supportsLeaseToken: true,
              claimTokens: true,
            }),
          });
          if (!pollRes.ok) {
            if (!failedPolls.has(app)) {
              app.client.logger.warn(`Vein connect() poll failed for ${app.client.id} (${pollRes.status}), retrying`);
              failedPolls.add(app);
            }
            continue;
          }
          failedPolls.delete(app);
          const { runs, repoll } = (await pollRes.json()) as {
            repoll?: boolean;
            runs: Array<{
              runId: string;
              fnId: string;
              claimGen?: number;
              leaseToken?: number;
              claimToken?: string;
              payload: any;
            }>;
          };
          if (repoll === true) ranAny = true;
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
                env,
                leaseToken: item.leaseToken ?? item.claimGen,
                claimGen: item.claimGen ?? item.leaseToken ?? 0,
                claimToken: item.claimToken ?? "",
                status: resp.status,
                body: respBody,
                logs: resp.headers.get("x-vein-logs") ?? undefined,
                logsTruncated: resp.headers.get("x-vein-logs-truncated") ?? undefined,
                noRetry,
                retryAfter,
                attempt: item.payload?.ctx?.attempt ?? 0,
                maxAttempts: item.payload?.ctx?.max_attempts ?? 4,
              });
              const canRetryAck =
                item.claimGen !== undefined ||
                item.leaseToken !== undefined ||
                (typeof item.claimToken === "string" && item.claimToken.length > 0);
              let ackDeadline = Date.now() + 60_000;
              let ackBackoffMs = 50;
              while (true) {
                if (closeDeadline !== null) {
                  ackDeadline = Math.min(ackDeadline, closeDeadline);
                }
                const remainingMs = ackDeadline - Date.now();
                if (remainingMs <= 0) {
                  app.client.logger.error(
                    `Vein connect() ack failed after retries for run ${item.runId}`
                  );
                  break;
                }
                try {
                  const ackRes = await globalThis.fetch(`${baseUrl}/v1/connect/ack`, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      "X-Inngest-Env": env,
                      ...authHeaders,
                    },
                    body: ackBody,
                    signal:
                      closeDeadline !== null
                        ? AbortSignal.timeout(Math.max(1, remainingMs))
                        : undefined,
                  });
                  if (ackRes.ok || ackRes.status === 409) break;
                  if (!canRetryAck || (ackRes.status < 500 && ackRes.status !== 429)) {
                    app.client.logger.error(
                      `Vein connect() ack rejected (${ackRes.status}) for run ${item.runId}`
                    );
                    break;
                  }
                } catch {
                  if (!canRetryAck) {
                    app.client.logger.error(
                      `Vein connect() ack failed (no lease/claim token for safe retry) for run ${item.runId}`
                    );
                    break;
                  }
                  // Transient network/storage failure; retry below
                }
                if (closeDeadline !== null) {
                  ackDeadline = Math.min(ackDeadline, closeDeadline);
                }
                const waitMs = Math.min(ackBackoffMs, Math.max(0, ackDeadline - Date.now()));
                if (waitMs <= 0) {
                  app.client.logger.error(
                    `Vein connect() ack failed after retries for run ${item.runId}`
                  );
                  break;
                }
                await new Promise((r) => setTimeout(r, waitMs));
                ackBackoffMs = Math.min(ackBackoffMs * 2, 1000);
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
      closeDeadline = Date.now() + 10_000;
      await loop;
    },
  };
}
