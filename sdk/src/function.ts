import type { Inngest } from "./client.js";
import type { InngestMiddleware } from "./middleware.js";
import type {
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

  public getConfig(appId: string, appUrl: string): Record<string, unknown> {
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

    return {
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
            url: `${appUrl}?fnId=${encodeURIComponent(fnId)}&stepId=step`,
          },
          retries: {
            attempts: this.opts.retries ?? 3,
          },
        },
      },
    };
  }
}

export namespace InngestFunction {
  export type Any = InngestFunction<any, any, any, any, any, any>;
  export type Options = FunctionOptions<any>;
}
