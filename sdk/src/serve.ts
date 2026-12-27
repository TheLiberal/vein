import { SDK_HEADER, SDK_VERSION } from "./version.js";
import type { Inngest } from "./client.js";
import {
  describeError,
  internalEvents,
  StepError,
  safeInstanceOf,
  readRetryAfter,
  retryHeader,
  isTerminalError,
} from "./errors.js";
import type { InngestFunction } from "./function.js";
import { createStepTurn, validStepMap } from "./step.js";
import { turnLogs } from "./logs.js";
import { executeTurn, validEventBatch } from "./execution.js";
import type { EventPayload, FunctionRunHookArgs } from "./types.js";

export const _INTERNAL_CONNECT_DISPATCH = Symbol("vein.internal.connectDispatch");

export interface ServeHandlerOptions {
  client: Inngest.Any;
  functions: readonly InngestFunction.Any[];
  servePath?: string;
  serveHost?: string;
  signingKey?: string;
  signingKeyFallback?: string;
  /** Compatibility option. HTTP status and headers require buffering the turn. */
  streaming?: "allow" | "force" | false;
  logLevel?: "fatal" | "error" | "warn" | "info" | "debug" | "silent";
  /** @internal */
  [_INTERNAL_CONNECT_DISPATCH]?: boolean;
}

// Vein currently retains the branch prefix for registration and delivery.
function engineKey(key: string) {
  return key.replace(/^signkey-(prod|test)-/, "");
}

async function computeHmacHex(cleanKey: string, message: string): Promise<string> {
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
  sigHeader: string | null,
  fallback?: string
): Promise<string | undefined> {
  if (!sigHeader) return undefined;
  const parts = Object.fromEntries(sigHeader.split("&").map((kv) => kv.split("=")));
  const ts = parts.t;
  const sig = parts.s;
  if (!ts || !sig || !/^\d+$/.test(ts)) return undefined;
  const tsNum = Number(ts);
  const nowSecs = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(tsNum) || Math.abs(nowSecs - tsNum) > 300) {
    return undefined;
  }
  for (const key of [signingKey, fallback]) {
    if (!key) continue;
    const candidates = key.startsWith("signkey-branch-")
      ? [key.slice("signkey-branch-".length), key] : [engineKey(key)];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const expected = await computeHmacHex(candidate, `${bodyText}${ts}`);
      if (constTimeEqual(expected, sig.toLowerCase())) return candidate;
    }
  }
  return undefined;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v && v.length > 0 ? v : undefined;
}

export function createServeHandler(opts: ServeHandlerOptions) {
  const { client, functions } = opts;
  const isInternalConnect = opts[_INTERNAL_CONNECT_DISPATCH] === true;

  function usableKey(key?: string) {
    return key?.replace(/^signkey-(prod|test|branch)-/, "").trim() ? key : undefined;
  }

  function resolveFallback() {
    const env = (globalThis as any).process?.env;
    return usableKey(opts.signingKeyFallback || env?.VEIN_SIGNING_KEY_FALLBACK || env?.INNGEST_SIGNING_KEY_FALLBACK);
  }

  function resolveSigningKey(): string | undefined {
    const procEnv: Record<string, string | undefined> | undefined = (globalThis as any).process?.env;
    return usableKey(nonEmpty(opts.signingKey) ?? nonEmpty(procEnv?.VEIN_SIGNING_KEY) ?? nonEmpty(procEnv?.INNGEST_SIGNING_KEY));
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
    let verifiedPullKey: string | undefined;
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
          req.headers.get("x-inngest-signature"), resolveFallback()
        );
        if (!valid) {
          return Response.json(
            { error: "Invalid X-Inngest-Signature" },
            { status: 401 }
          );
        }
        verifiedPullKey = valid;
      } else {
        // Non-pull-sync push registration in production requires caller auth (admin token,
        // signing key bearer, or valid signature) AND a pinned serveHost.
        const authHdr = req.headers.get("authorization") ?? "";
        const okAdmin = Boolean(adminToken && constTimeEqual(authHdr.trim(), `Bearer ${adminToken}`));
        const okKey = Boolean(signingKey && [signingKey, resolveFallback()].some(key =>
          key && constTimeEqual(authHdr.trim(), `Bearer ${key}`)));
        const okSig = Boolean(
          signingKey && (await verifySignature(signingKey, "", req.headers.get("x-inngest-signature"), resolveFallback()))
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
        const sigHex = await computeHmacHex(engineKey(signingKey), `${bodyStr}${tsSecs}`);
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
    if (isPullSync && challenge && signingKey && (client.isDev || (verifiedPullKey && Boolean(configuredHost)))) {
      respHeaders["X-Vein-Ownership-Proof"] = await computeHmacHex(
        verifiedPullKey ?? engineKey(signingKey),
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
    const direct = fnMap.get(fnId);
    const alias = !direct && fnId.endsWith("-failure") ? fnMap.get(fnId.slice(0, -8)) : undefined;
    const fn = direct ?? (alias?.opts.onFailure ? alias : undefined);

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
        req.headers.get("x-inngest-signature"), resolveFallback()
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
        legacy_step_ids?: boolean;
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

    if (typeof body?.event?.name !== "string") {
      return Response.json(
        { error: "Missing event name" },
        { status: 400, headers: { "X-Inngest-No-Retry": "true" } }
      );
    }
    if (body.events !== undefined && !validEventBatch(body.events)) {
      return Response.json(
        { error: "Invalid event batch" },
        { status: 400, headers: { "X-Inngest-No-Retry": "true" } }
      );
    }
    const event = body.event;
    const invalidTrigger = event.name === internalEvents.FunctionFailed &&
      ((event.data?.event !== undefined && typeof event.data.event?.name !== "string") ||
       (event.data?.events !== undefined && !validEventBatch(event.data.events)));
    if (invalidTrigger || (alias && (event.name !== internalEvents.FunctionFailed ||
        (!event.data?.event && !event.data?.events?.length) ||
        (event.data?.function_id != null && ![fn.id(), fn.id(client.id)].includes(event.data.function_id))))) {
      return Response.json({ error: "Invalid failure notification" }, { status: 400, headers: { "X-Inngest-No-Retry": "true" } });
    }
    const events = body.events?.length ? body.events : [event];
    if (body.steps !== undefined && !validStepMap(body.steps)) {
      return Response.json(
        { error: "Invalid step map" },
        { status: 400, headers: { "X-Inngest-No-Retry": "true" } }
      );
    }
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
      finalAttempt: attempt + 1 >= maxAttempts,
      sendEvents: (payloads) => fn.client.sendWithTransport(payloads, undefined, fn),
      appId: client.id,
      runId,
      replayCount,
      legacyStepIds: body.ctx?.legacy_step_ids === true,
    });
    const step = stepTurn.step;

    const runCtx: FunctionRunHookArgs["ctx"] = {
      event,
      events,
      step,
      logger: client.logger,
      runId,
      attempt,
      maxAttempts,
    };

    const logs = turnLogs();
    const { interrupt, result: resultBox } = await executeTurn(
      fn, runCtx, memoizedSteps, stepTurn, [req], client.id, Boolean(alias), logs.capture
    );
    if (interrupt) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Inngest-SDK": SDK_HEADER,
        ...logs.headers(),
      };
      const delay = interrupt.retryAfter;
      if (delay) headers["Retry-After"] = delay;
      if (interrupt.noRetry) {
        headers["X-Inngest-No-Retry"] = "true";
      }
      // After a successful retry, the next durable step gets its own budget.
      // The engine ignores this flag if any sibling still needs a retry.
      const ops = interrupt.opcodes.map(op => {
        if (op.replayError) return { ...op, error: { ...op.error, __veinAttempt: attempt } };
        return attempt > 0 && op.op === "StepRun" ? { ...op, resetAttempt: true } : op;
      });
      return Response.json(ops, { status: 206, headers });
    }

    if (resultBox.error !== undefined) {
      const err = resultBox.error;
      const payload = describeError(err);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Inngest-SDK": SDK_HEADER,
        ...logs.headers(),
      };
      let status = 500;
      if (isTerminalError(err)) {
        status = 400;
        headers["X-Inngest-No-Retry"] = "true";
      } else if (safeInstanceOf(err, StepError)) {
        // An uncaught replay error is already exhausted. Preserve HTTP 500.
        headers["X-Inngest-No-Retry"] = "true";
      } else {
        const { seconds, deadlineMs } = readRetryAfter(err, payload.name);
        const delay = retryHeader(seconds, deadlineMs);
        if (delay) headers["Retry-After"] = delay;
      }

      return Response.json(payload, { status, headers });
    }

    return new Response(resultBox.json, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Inngest-SDK": SDK_HEADER,
        ...logs.headers(),
      },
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
