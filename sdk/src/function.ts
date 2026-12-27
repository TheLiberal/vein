import type { Inngest } from "./client.js";
import { InngestExecutionV1 } from "./internals.js";
import { isTerminalError, RetryAfterError, safeInstanceOf, serializeError } from "./errors.js";
import type { InngestMiddleware } from "./middleware.js";
import type {
  EventPayload,
  FunctionOptions,
  Handler,
  TriggerOptions,
} from "./types.js";

export class InngestFunction<
  TOpts extends InngestFunction.Options = InngestFunction.Options,
  THandler extends Handler.Any = Handler.Any,
  TFailureHandler extends Handler.Any | undefined = any,
  TClient extends Inngest.Any = Inngest.Any,
  TMiddleware extends readonly InngestMiddleware.Any[] = readonly InngestMiddleware.Any[],
  TTriggers extends readonly TriggerOptions[] = readonly TriggerOptions[],
> {
  public readonly opts: TOpts & {
    triggers?: TriggerOptions[];
    onFailure?: TFailureHandler;
  };
  public readonly fn: THandler;
  public readonly client: TClient;
  public readonly triggers: TTriggers;

  constructor(
    client: TClient,
    opts: TOpts & { onFailure?: TFailureHandler },
    triggers: TTriggers,
    fn: THandler
  ) {
    this.client = client;
    this.triggers = triggers;
    this.opts = {
      ...opts,
      triggers: Array.isArray(triggers) ? [...triggers] : [triggers as unknown as TriggerOptions],
    };
    this.fn = fn;
  }

  public get name(): string {
    return this.opts.name || this.opts.id;
  }

  public id(prefix?: string): string {
    const rawId = this.opts.id;
    if (!prefix) return rawId;
    if (rawId.startsWith(`${prefix}-`)) return rawId;
    return `${prefix}-${rawId}`;
  }

  public getConfig(opts: { baseUrl: URL | string; appPrefix: string }): Record<string, unknown>[];
  public getConfig(appId: string, appUrl: string): Record<string, unknown>;
  public getConfig(
    appIdOrOpts: string | { baseUrl: URL | string; appPrefix: string },
    appUrl?: string
  ): Record<string, unknown> | Record<string, unknown>[] {
    const objectForm = typeof appIdOrOpts === "object" && appIdOrOpts !== null;
    const appId = objectForm ? appIdOrOpts.appPrefix : appIdOrOpts;
    const resolvedUrl = objectForm ? String(appIdOrOpts.baseUrl) : (appUrl ?? "");
    const fnId = this.id(appId);
    const triggers = (this.opts.triggers ?? []).map((t) => {
      if ("cron" in t) {
        return { cron: t.cron };
      }
      return {
        event: t.event,
        ...(t.if != null ? { expression: t.if } : {}),
      };
    });

    const concurrency =
      this.opts.concurrency === undefined
        ? undefined
        : typeof this.opts.concurrency === "number"
          ? [{ limit: this.opts.concurrency }]
          : Array.isArray(this.opts.concurrency)
            ? this.opts.concurrency
            : [this.opts.concurrency];

    const primary: Record<string, unknown> = {
      id: fnId,
      name: this.name,
      triggers,
      retries: this.opts.retries ?? 3,
      ...(concurrency ? { concurrency } : {}),
      ...(this.opts.throttle ? { throttle: this.opts.throttle } : {}),
      ...(this.opts.debounce ? { debounce: this.opts.debounce } : {}),
      ...(this.opts.rateLimit ? { rateLimit: this.opts.rateLimit } : {}),
      ...(this.opts.batchEvents ? { batchEvents: this.opts.batchEvents } : {}),
      ...(this.opts.singleton ? { singleton: this.opts.singleton } : {}),
      ...(this.opts.cancelOn ? { cancel: this.opts.cancelOn } : {}),
      ...(this.opts.idempotency != null ? { idempotency: this.opts.idempotency } : {}),
      ...(this.opts.priority ? { priority: this.opts.priority } : {}),
      ...(this.opts.timeouts ? { timeouts: this.opts.timeouts } : {}),
      hasOnFailure: Boolean(this.opts.onFailure),
      steps: {
        step: {
          id: "step",
          name: "step",
          runtime: {
            type: "http",
            url: `${resolvedUrl}?fnId=${encodeURIComponent(fnId)}&stepId=step`,
          },
          retries: {
            attempts: this.opts.retries ?? 3,
          },
        },
      },
    };
    if (!objectForm) return primary;
    if (!this.opts.onFailure) return [primary];
    const failureId = `${fnId}-failure`;
    const failureConfig: Record<string, unknown> = {
      id: failureId,
      name: `${this.name} (failure)`,
      triggers: [
        {
          event: "inngest/function.failed",
          expression: `event.data.function_id == '${fnId}'`,
        },
      ],
      retries: 0,
      steps: {
        step: {
          id: "step",
          name: "step",
          runtime: {
            type: "http",
            url: `${resolvedUrl}?fnId=${encodeURIComponent(failureId)}&stepId=step`,
          },
          retries: { attempts: 0 },
        },
      },
    };
    return [primary, failureConfig];
  }

  public createExecution(options: {
    version?: number;
    partialOptions?: {
      data?: {
        event: EventPayload;
        events?: EventPayload[];
        runId: string;
        attempt?: number;
        maxAttempts?: number;
      };
      stepState?: Record<string, { id?: string; data?: unknown; error?: unknown }>;
      requestedRunStep?: string;
      stepMode?: string;
      reqArgs?: readonly any[];
    };
    data?: {
      event: EventPayload;
      events?: EventPayload[];
      runId: string;
      attempt?: number;
      maxAttempts?: number;
    };
    stepState?: Record<string, { id?: string; data?: unknown; error?: unknown }>;
    requestedRunStep?: string;
    stepMode?: string;
    reqArgs?: readonly any[];
  }) {
    const fn = this;
    const resolved = options.partialOptions ?? options;
    return {
      async start(): Promise<{
        type: string;
        data?: unknown;
        error?: unknown;
        retriable?: boolean | string;
        step?: { id: string; op?: string; name?: string; displayName?: string; data?: unknown; error?: unknown; opts?: Record<string, unknown> };
        steps?: { id: string; op?: string; name?: string; displayName?: string; data?: unknown; error?: unknown; opts?: Record<string, unknown> }[];
      }> {
        const rawState = resolved.stepState ?? {};
        const stepMap: Record<string, any> = {};
        for (const [k, v] of Object.entries(rawState)) {
          if (v && typeof v === "object" && "error" in v && v.error !== undefined) {
            stepMap[k] = { error: v.error };
          } else if (v && typeof v === "object" && "data" in v) {
            stepMap[k] = { data: v.data };
          } else {
            stepMap[k] = { data: v };
          }
        }
        const memoLookup = new Proxy(stepMap, {
          get(target, prop) {
            if (typeof prop === "string") {
              if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
              const hashed = InngestExecutionV1._internals.hashId(prop);
              if (Object.prototype.hasOwnProperty.call(target, hashed)) return target[hashed];
            }
            return Reflect.get(target, prop);
          },
          has(target, prop) {
            if (typeof prop === "string") {
              if (Object.prototype.hasOwnProperty.call(target, prop)) return true;
              const hashed = InngestExecutionV1._internals.hashId(prop);
              if (Object.prototype.hasOwnProperty.call(target, hashed)) return true;
            }
            return Reflect.has(target, prop);
          },
          getOwnPropertyDescriptor(target, prop) {
            if (typeof prop === "string") {
              if (Object.prototype.hasOwnProperty.call(target, prop)) {
                return Reflect.getOwnPropertyDescriptor(target, prop);
              }
              const hashed = InngestExecutionV1._internals.hashId(prop);
              if (Object.prototype.hasOwnProperty.call(target, hashed)) {
                return { configurable: true, enumerable: true, value: target[hashed], writable: true };
              }
            }
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
        });
        const data = resolved.data ?? { event: { name: "", data: {} }, runId: "" };
        const attempt = data.attempt ?? 0;
        const maxAttempts = data.maxAttempts ?? ((fn.opts.retries ?? 3) + 1);
        const [{ executeTurn }, { createStepTurn }] = await Promise.all([
          import("./execution.js"),
          import("./step.js"),
        ]);
        const stepTurn = createStepTurn({
          memoizedSteps: memoLookup,
          finalAttempt: attempt + 1 >= maxAttempts,
          sendEvents: (payloads) => fn.client.sendWithTransport(payloads, undefined, fn),
          appId: fn.client.id,
          runId: data.runId,
          requestedRunStep: resolved.requestedRunStep,
          discoverParallel: resolved.stepMode === "async" && !resolved.requestedRunStep,
        });
        const event = data.event;
        const events = data.events?.length ? data.events : [event];
        const ctx: any = {
          event,
          events,
          step: stepTurn.step,
          runId: data.runId,
          attempt,
          maxAttempts,
          logger: fn.client.logger,
        };
        const { interrupt, result } = await executeTurn(
          fn,
          ctx,
          memoLookup,
          stepTurn,
          resolved.reqArgs ?? []
        );
        if (interrupt) {
          const ops = interrupt.opcodes.map((op) => ({
            id: InngestExecutionV1._internals.hashId(op.id),
            op: op.op,
            name: op.op === "Sleep" && typeof op.opts?.duration === "string"
              ? op.opts.duration
              : op.name,
            displayName: op.name,
            ...(op.data !== undefined ? { data: op.data } : {}),
            ...(op.error !== undefined ? { error: op.error } : {}),
            ...(op.opts !== undefined ? { opts: op.opts } : {}),
          }));
          if (ops.length === 1 && (ops[0]!.op === "StepRun" || ops[0]!.op === "StepError")) {
            const retriable = ops[0]!.op === "StepError"
              ? (interrupt.noRetry ? false : (interrupt.retryAfter ?? true))
              : undefined;
            return {
              type: "step-ran",
              step: ops[0]!,
              ...(retriable !== undefined ? { retriable } : {}),
            };
          }
          return { type: "steps-found", steps: ops };
        }
        if (result.error !== undefined) {
          const err = result.error;
          const retriable = isTerminalError(err)
            ? false
            : safeInstanceOf(err, RetryAfterError)
              ? String((err as RetryAfterError).retryAfter)
              : true;
          return {
            type: "function-rejected",
            error: serializeError(err),
            retriable,
          };
        }
        return {
          type: "function-resolved",
          data: result.json !== undefined ? JSON.parse(result.json) : undefined,
        };
      },
    };
  }
}

export namespace InngestFunction {
  export type Any = InngestFunction<any, any, any, any, any, any>;
  export type Options = FunctionOptions<any>;
}
