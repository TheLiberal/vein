import { SDK_HEADER, SDK_VERSION } from "./version.js";
import type { Inngest } from "./client.js";
import {
  internalEvents,
  NonRetriableError,
  RetryAfterError,
  StepInterrupt,
} from "./errors.js";
import type { InngestFunction } from "./function.js";
import { createStepTurn } from "./step.js";
import type { EventPayload, MiddlewareRunHooks } from "./types.js";

export const _INTERNAL_CONNECT_DISPATCH = Symbol("vein.internal.connectDispatch");

export interface ServeHandlerOptions {
  client: Inngest.Any;
  functions: readonly InngestFunction.Any[];
  servePath?: string;
  serveHost?: string;
  signingKey?: string;
  streaming?: "allow" | "force" | false;
  logLevel?: "fatal" | "error" | "warn" | "info" | "debug" | "silent";
  /** @internal */
  [_INTERNAL_CONNECT_DISPATCH]?: boolean;
}

function formatRetryAfterSeconds(retryAfter: string | number | Date): string {
  if (retryAfter instanceof Date) {
    return String(Math.max(1, Math.ceil((retryAfter.getTime() - Date.now()) / 1000)));
  }
  if (typeof retryAfter === "number") {
    return String(Math.max(1, Math.ceil(retryAfter)));
  }
  const m = String(retryAfter).trim().match(/^(\d+)(ms|s|m|h|d)?$/);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] ?? "s";
    if (unit === "ms") return String(Math.max(1, Math.ceil(n / 1000)));
    if (unit === "s") return String(n);
    if (unit === "m") return String(n * 60);
    if (unit === "h") return String(n * 3600);
    if (unit === "d") return String(n * 86400);
  }
  return "60";
}

async function computeHmacHex(signingKey: string, message: string): Promise<string> {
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

function constTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifySignature(
  signingKey: string,
  bodyText: string,
  sigHeader: string | null
): Promise<boolean> {
  if (!sigHeader) return false;
  const parts = Object.fromEntries(sigHeader.split("&").map((kv) => kv.split("=")));
  const ts = parts.t;
  const sig = parts.s;
  if (!ts || !sig || !/^\d+$/.test(ts)) return false;
  const tsNum = Number(ts);
  const nowSecs = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(tsNum) || Math.abs(nowSecs - tsNum) > 300) {
    return false;
  }
  const expected = await computeHmacHex(signingKey, `${bodyText}${ts}`);
  return constTimeEqual(expected, sig.toLowerCase());
}

function nonEmpty(v: string | undefined): string | undefined {
  return v && v.length > 0 ? v : undefined;
}

export function createServeHandler(opts: ServeHandlerOptions) {
  const { client, functions } = opts;
  const isInternalConnect = opts[_INTERNAL_CONNECT_DISPATCH] === true;

  function resolveSigningKey(): string | undefined {
    const procEnv: Record<string, string | undefined> | undefined = (globalThis as any).process?.env;
    return nonEmpty(opts.signingKey) ?? nonEmpty(procEnv?.VEIN_SIGNING_KEY) ?? nonEmpty(procEnv?.INNGEST_SIGNING_KEY);
  }

  function resolveConfiguredHost(): string | undefined {
    const procEnv: Record<string, string | undefined> | undefined = (globalThis as any).process?.env;
    return nonEmpty(opts.serveHost) ?? nonEmpty(procEnv?.VEIN_SERVE_HOST) ?? nonEmpty(procEnv?.INNGEST_SERVE_HOST);
  }

  // Build fast O(1) lookup table by full ID and raw slug
  const fnMap = new Map<string, InngestFunction.Any>();
  for (const fn of functions) {
    fnMap.set(fn.id(client.id), fn);
    fnMap.set(fn.id(), fn);
  }

  function resolveAppUrl(req: Request): string {
    const u = new URL(req.url);
    const host = resolveConfiguredHost() ?? `${u.protocol}//${u.host}`;
    const path = opts.servePath ?? u.pathname;
    const rawQs = u.search.startsWith("?") ? u.search.slice(1) : "";
    const kept = rawQs
      ? rawQs.split("&").filter((part) => {
          const eqIdx = part.indexOf("=");
          const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
          let decodedKey = rawKey;
          try {
            decodedKey = decodeURIComponent(rawKey);
          } catch {}
          return decodedKey !== "fnId" && decodedKey !== "stepId";
        })
      : [];
    const qs = kept.length > 0 ? `?${kept.join("&")}` : "";
    return `${host.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}${qs}`;
  }

  function buildRegistrationPayload(appUrl: string) {
    return {
      appName: client.id,
      url: appUrl,
      appVersion: client.appVersion ?? "",
      env: client.env ?? "",
      framework: "vein-fetch",
      sdk: SDK_HEADER,
      deployType: "ping",
      functions: functions.map((fn) => fn.getConfig(client.id, appUrl)),
    };
  }

  async function handleGet(req: Request): Promise<Response> {
    const appUrl = resolveAppUrl(req);
    return Response.json(
      {
        function_count: functions.length,
        has_event_key: Boolean(client.getEventKey()),
        has_signing_key: Boolean(resolveSigningKey()),
        mode: client.isDev ? "dev" : "cloud",
        schema_version: "2024-05-24",
        sdk_language: "ts",
        sdk_version: `vein-${SDK_VERSION}`,
        app_id: client.id,
        url: appUrl,
      },
      {
        status: 200,
        headers: {
          "X-Inngest-SDK": SDK_HEADER,
          "X-Vein-SDK": SDK_VERSION,
        },
      }
    );
  }

  async function handlePut(req: Request): Promise<Response> {
    const procEnv: Record<string, string | undefined> | undefined = (globalThis as any).process?.env;
    const signingKey = resolveSigningKey();
    const adminToken = procEnv?.VEIN_ADMIN_TOKEN;
    const configuredHost = resolveConfiguredHost();
    const isPullSync = req.headers.get("x-vein-pull-sync") === "1";
    const challenge = req.headers.get("x-vein-ownership-challenge");

    // In non-dev mode, never allow an unauthenticated caller to mint ownership proofs or
    // trigger credentialed /fn/register pushes using an untrusted Host header.
    let verifiedPullSyncSig = false;
    if (!client.isDev) {
      if (challenge && !isPullSync) {
        return Response.json(
          { error: "X-Vein-Ownership-Challenge requires X-Vein-Pull-Sync: 1" },
          { status: 400 }
        );
      }
      if (isPullSync) {
        if (!signingKey) {
          return Response.json(
            { error: "Signing key required for pull-sync/ownership challenge" },
            { status: 401 }
          );
        }
        const valid = await verifySignature(
          signingKey,
          "",
          req.headers.get("x-inngest-signature")
        );
        if (!valid) {
          return Response.json(
            { error: "Invalid X-Inngest-Signature" },
            { status: 401 }
          );
        }
        verifiedPullSyncSig = true;
      } else {
        // Non-pull-sync push registration in production requires caller auth (admin token,
        // signing key bearer, or valid signature) AND a pinned serveHost.
        const authHdr = req.headers.get("authorization") ?? "";
        const okAdmin = Boolean(adminToken && constTimeEqual(authHdr.trim(), `Bearer ${adminToken}`));
        const okKey = Boolean(signingKey && constTimeEqual(authHdr.trim(), `Bearer ${signingKey}`));
        const okSig = Boolean(
          signingKey && (await verifySignature(signingKey, "", req.headers.get("x-inngest-signature")))
        );
        if (!okAdmin && !okKey && !okSig) {
          return Response.json(
            { error: "Unauthorized PUT registration in non-dev mode" },
            { status: 401 }
          );
        }
        if (!configuredHost) {
          return Response.json(
            { error: "serveHost (or VEIN_SERVE_HOST) must be configured for non-dev push registration" },
            { status: 400 }
          );
        }
      }
    }

    const appUrl = resolveAppUrl(req);
    const payload = buildRegistrationPayload(appUrl);

    const baseUrl = client.getBaseUrl();
    if (baseUrl && !isPullSync) {
      const bodyStr = JSON.stringify(payload);
      const regHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Inngest-SDK": SDK_HEADER,
      };
      if (adminToken) {
        regHeaders["Authorization"] = `Bearer ${adminToken}`;
      } else if (signingKey) {
        const tsSecs = Math.floor(Date.now() / 1000);
        const sigHex = await computeHmacHex(signingKey, `${bodyStr}${tsSecs}`);
        regHeaders["X-Inngest-Signature"] = `t=${tsSecs}&s=${sigHex}`;
        regHeaders["Authorization"] = `Bearer ${signingKey}`;
      }
      if (client.env) {
        regHeaders["X-Inngest-Env"] = client.env;
      }
      try {
        const res = await globalThis.fetch(`${baseUrl}/fn/register`, {
          method: "PUT",
          headers: regHeaders,
          body: bodyStr,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          return Response.json(
            { error: `Vein registration failed (${res.status})`, detail: errText },
            { status: res.status }
          );
        }
      } catch {
        // Non-fatal if Vein engine is unreachable during local pull-sync
      }
    }

    const respHeaders: Record<string, string> = {
      "X-Inngest-SDK": SDK_HEADER,
    };
    // Only emit X-Vein-Ownership-Proof on verified pull-sync requests (and in non-dev mode,
    // only when serveHost is explicitly configured so untrusted Host headers can never be signed).
    if (isPullSync && challenge && signingKey && (client.isDev || (verifiedPullSyncSig && Boolean(configuredHost)))) {
      respHeaders["X-Vein-Ownership-Proof"] = await computeHmacHex(
        signingKey,
        `${challenge}:${appUrl}`
      );
    }

    return Response.json(payload, {
      status: 200,
      headers: respHeaders,
    });
  }

  async function handlePost(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const fnIds = url.searchParams.getAll("fnId");
    const fnId = fnIds.length > 0 ? fnIds[fnIds.length - 1] : "";
    const fn = fnMap.get(fnId);

    if (!fn) {
      return Response.json(
        { error: `Function '${fnId}' not found` },
        { status: 404, headers: { "X-Inngest-No-Retry": "true" } }
      );
    }

    const rawText = await req.text();
    const signingKey = resolveSigningKey();
    if (!client.isDev && !isInternalConnect) {
      if (!signingKey) {
        return Response.json(
          { error: "Signing key required in non-dev mode" },
          { status: 401, headers: { "X-Inngest-No-Retry": "true" } }
        );
      }
      const valid = await verifySignature(
        signingKey,
        rawText,
        req.headers.get("x-inngest-signature")
      );
      if (!valid) {
        return Response.json(
          { error: "Invalid X-Inngest-Signature" },
          { status: 401, headers: { "X-Inngest-No-Retry": "true" } }
        );
      }
    }

    let body: {
      event: EventPayload;
      events?: EventPayload[];
      steps?: Record<string, any>;
      ctx?: {
        fn_id?: string;
        run_id?: string;
        attempt?: number;
        max_attempts?: number;
        replay_count?: number;
      };
    };
    try {
      body = JSON.parse(rawText) as typeof body;
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers: { "X-Inngest-No-Retry": "true" } }
      );
    }

    const event = body.event;
    const events = body.events && body.events.length > 0 ? body.events : [event];
    const memoizedSteps = body.steps ?? {};
    const runId = body.ctx?.run_id ?? req.headers.get("x-inngest-run-id") ?? "";
    const attempt =
      body.ctx?.attempt ?? Number(req.headers.get("x-inngest-attempt") ?? 0);
    const maxAttempts =
      body.ctx?.max_attempts ??
      (req.headers.get("x-inngest-max-attempts")
        ? Number(req.headers.get("x-inngest-max-attempts"))
        : (fn.opts.retries ?? 3) + 1);

    const replayCount =
      typeof body.ctx?.replay_count === "number" ? body.ctx.replay_count : undefined;
    const stepTurn = createStepTurn({
      memoizedSteps,
      sendEvents: (payloads) => client.send(payloads),
      appId: client.id,
      runId,
      replayCount,
    });
    const step = stepTurn.step;

    const isOwnFailure =
      event?.name === internalEvents.FunctionFailed &&
      typeof fn.opts.onFailure === "function" &&
      event?.data?.function_id === fn.id(client.id);

    let runCtx: Record<string, any> = {
      event,
      events,
      step,
      logger: client.logger,
      runId,
      attempt,
      maxAttempts,
      ...(isOwnFailure
        ? {
            error: Object.assign(
              new Error(event?.data?.error?.message ?? "Function failed"),
              {
                name: event?.data?.error?.name ?? "Error",
                stack: event?.data?.error?.stack,
              }
            ),
          }
        : {}),
    };

    // Initialize all middleware (client-level + function-level)
    const allMiddleware = [...client.middleware, ...(fn.opts.middleware ?? [])];
    const runHooksList: MiddlewareRunHooks[] = [];

    for (const mw of allMiddleware) {
      const reg = await mw.init({ client, fn });
      if (reg.onFunctionRun) {
        const hooks = await reg.onFunctionRun({
          ctx: runCtx as any,
          fn,
          steps: memoizedSteps,
          reqArgs: [req],
        });
        runHooksList.push(hooks);
      }
    }

    // transformInput
    for (const hooks of runHooksList) {
      if (hooks.transformInput) {
        const transformed = await hooks.transformInput({
          ctx: runCtx,
          fn,
          steps: memoizedSteps,
        });
        if (transformed?.ctx) {
          runCtx = { ...runCtx, ...transformed.ctx };
        }
      }
    }

    for (const hooks of runHooksList) {
      if (hooks.beforeExecution) await hooks.beforeExecution();
    }

    const execTurn = async (): Promise<{
      status: number;
      headers: Record<string, string>;
      body: string;
    }> => {
      let resultData: any = undefined;
      let resultError: any = undefined;
      let interrupt: StepInterrupt | undefined = undefined;

      try {
        const targetHandler = isOwnFailure ? fn.opts.onFailure! : fn.fn;
        const outcome = await Promise.race([
          Promise.resolve()
            .then(() => targetHandler(runCtx))
            .then((data) => ({ kind: "done" as const, data })),
          stepTurn.turnInterrupt.then((intr) => ({ kind: "interrupt" as const, intr })),
        ]);
        if (outcome.kind === "interrupt") {
          interrupt = outcome.intr;
        } else {
          resultData = outcome.data;
        }
      } catch (err) {
        if (err instanceof StepInterrupt) {
          interrupt = err;
        } else {
          resultError = err;
        }
      } finally {
        stepTurn.dispose();
      }

      for (const hooks of runHooksList) {
        if (hooks.afterExecution) await hooks.afterExecution();
      }

      if (interrupt) {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "X-Inngest-SDK": SDK_HEADER,
        };
        if (interrupt.noRetry) {
          headers["X-Inngest-No-Retry"] = "true";
        }
        for (const hooks of runHooksList) {
          if (hooks.beforeResponse) await hooks.beforeResponse();
        }
        return { status: 206, headers, body: JSON.stringify(interrupt.opcodes) };
      }

      let resultBox: { data?: any; error?: any } = {
        data: resultData,
        error: resultError,
      };
      for (const hooks of runHooksList) {
        if (hooks.transformOutput) {
          const transformed = await hooks.transformOutput({ result: resultBox });
          if (transformed?.result) {
            resultBox = { ...resultBox, ...transformed.result };
          }
        }
      }

      for (const hooks of runHooksList) {
        if (hooks.finished) {
          await hooks.finished({ result: resultBox });
        }
      }

      for (const hooks of runHooksList) {
        if (hooks.beforeResponse) {
          await hooks.beforeResponse();
        }
      }

      if (resultBox.error !== undefined) {
        const err = resultBox.error;
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "X-Inngest-SDK": SDK_HEADER,
        };
        let status = 500;
        if (
          err instanceof NonRetriableError ||
          (err instanceof Error && (err as any).noRetry === true)
        ) {
          status = 400;
          headers["X-Inngest-No-Retry"] = "true";
        } else if (
          err instanceof RetryAfterError ||
          (err instanceof Error && err.name === "RetryAfterError")
        ) {
          status = 500;
          headers["Retry-After"] = formatRetryAfterSeconds((err as any).retryAfter ?? 60);
        }

        const payload =
          err instanceof Error
            ? { name: err.name, message: err.message, stack: err.stack }
            : { name: "Error", message: String(err) };

        return { status, headers, body: JSON.stringify(payload) };
      }

      return {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Inngest-SDK": SDK_HEADER,
        },
        body: JSON.stringify(resultBox.data === undefined ? null : resultBox.data),
      };
    };

    // Streaming keepalive mode (`streaming: 'force'`) prevents Vercel/proxy idle timeouts
    // on long-running steps by emitting periodic whitespace bytes while executing.
    if (opts.streaming === "force") {
      const encoder = new TextEncoder();
      const resultPromise = execTurn();
      let settled = false;
      resultPromise.finally(() => {
        settled = true;
      });

      // Wait briefly (25ms) so fast turns return exact HTTP status (200/206/400/500)
      // without streaming overhead; long turns stream keepalive spaces cleanly.
      const fastOutcome = await Promise.race([
        resultPromise.then((r) => ({ fast: true as const, r })),
        new Promise<{ fast: false }>((res) => setTimeout(() => res({ fast: false }), 25)),
      ]);

      if (fastOutcome.fast) {
        return new Response(fastOutcome.r.body, {
          status: fastOutcome.r.status,
          headers: fastOutcome.r.headers,
        });
      }

      const stream = new ReadableStream({
        async start(controller) {
          const timer = setInterval(() => {
            if (!settled) {
              try {
                controller.enqueue(encoder.encode(" "));
              } catch {}
            }
          }, 5000);
          try {
            const finalRes = await resultPromise;
            clearInterval(timer);
            controller.enqueue(encoder.encode(finalRes.body));
            controller.close();
          } catch (e) {
            clearInterval(timer);
            controller.error(e);
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Inngest-SDK": SDK_HEADER,
          "X-Vein-Streaming": "keepalive",
        },
      });
    }

    const finalRes = await execTurn();
    return new Response(finalRes.body, {
      status: finalRes.status,
      headers: finalRes.headers,
    });
  }

  return {
    GET: handleGet,
    POST: handlePost,
    PUT: handlePut,
    fetch: (req: Request) => {
      if (req.method === "GET") return handleGet(req);
      if (req.method === "PUT") return handlePut(req);
      if (req.method === "POST") return handlePost(req);
      return new Response("Method Not Allowed", { status: 405 });
    },
  };
}

export const serve = createServeHandler;
