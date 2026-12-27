import { _currentAsyncCtx, outsideHandler } from "./async-scope.js";
import { wireEvents } from "./inputs.js";
import { initializeMiddleware, replayLogger } from "./middleware.js";
import { SDK_HEADER } from "./version.js";
import { InngestFunction } from "./function.js";
import type { InngestMiddleware } from "./middleware.js";
import type {
  BaseHandlerCtx,
  ClientOptions,
  EventPayload,
  EventsFromRecord,
  FailureEventArgs,
  FunctionOptions,
  Logger,
  MergeCtx,
  MiddlewareCtx,
  MiddlewareRegisterReturn,
  TriggerOptions,
} from "./types.js";

const defaultLogger: Logger = {
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  debug: (...args) => console.debug(...args),
};

type ZodData<T> = T extends { data: infer D } ? ZodData<D>
  : T extends { _output: infer U } ? U : unknown;

type EventForName<T extends EventPayload, K extends string> =
  T extends unknown ? K extends T["name"] ? T & { name: K } : never : never;

export class EventSchemas<S extends Record<string, EventPayload> = {}> {
  declare readonly __events: S;

  public fromRecord<T extends Record<string, any>>() {
    return new EventSchemas<S & EventsFromRecord<T>>();
  }

  public fromZod<T extends Record<string, any>>(_schemas: T) {
    return new EventSchemas<S & {
      [K in keyof T & string]: EventPayload<ZodData<T[K]>> & { name: K }
    }>();
  }

  public fromUnion<T extends EventPayload>() {
    return new EventSchemas<S & { [K in T["name"]]: EventForName<T, K> }>();
  }
}

type TriggerEvent<TTrigger, TEvents extends Record<string, EventPayload>> =
  TTrigger extends readonly (infer U)[] ? TriggerEvent<U, TEvents> :
  TTrigger extends { event: infer E extends string }
    ? E extends keyof TEvents
      ? TEvents[E]
      : EventPayload & { name: E }
    : EventPayload;

export class Inngest<
  TMiddleware extends readonly InngestMiddleware.Any[] | undefined = undefined,
  TEvents extends Record<string, EventPayload> = Record<string, EventPayload>,
  TResolvedCtx extends Record<string, any> = MiddlewareCtx<TMiddleware>,
> {
  public readonly id: string;
  public readonly name: string;
  public readonly appVersion?: string;
  public readonly env?: string;
  public readonly isDev: boolean;
  public readonly logger: Logger;
  public readonly rawMiddleware: readonly InngestMiddleware.Any[];
  private middlewarePromise?: Promise<MiddlewareRegisterReturn[]>;
  private eventKey: string;
  private baseUrl: string;
  private readonly fetchImpl?: typeof globalThis.fetch;

  constructor(opts: ClientOptions<TMiddleware, EventSchemas<TEvents> | TEvents>) {
    this.id = opts.id;
    this.name = opts.name ?? opts.id;
    this.appVersion = opts.appVersion;
    this.env = opts.env;
    const procEnv: Record<string, string | undefined> | undefined = (
      globalThis as any
    ).process?.env;
    this.isDev = Boolean(
      opts.isDev ??
        (procEnv?.INNGEST_DEV === "1" ||
          procEnv?.INNGEST_DEV === "true" ||
          procEnv?.VEIN_DEV === "1")
    );
    this.eventKey =
      opts.eventKey ??
      procEnv?.VEIN_EVENT_KEY ??
      procEnv?.INNGEST_EVENT_KEY ??
      "local";
    this.baseUrl = (
      opts.baseUrl ??
      procEnv?.VEIN_BASE_URL ??
      procEnv?.INNGEST_BASE_URL ??
      "http://127.0.0.1:8288"
    ).replace(/\/$/, "");
    this.logger = opts.logger ?? defaultLogger;
    this.rawMiddleware = opts.middleware ?? [];
    this.fetchImpl = opts.fetch;
  }

  public get middleware(): Promise<MiddlewareRegisterReturn[]> {
    if (!this.middlewarePromise) {
      const builtInLogger: MiddlewareRegisterReturn = {
        onFunctionRun: () => {
          let replaying = true;
          return {
            transformInput: ({ ctx }) => ({
              ctx: {
                logger: replayLogger(ctx.logger ?? this.logger, () => replaying),
              },
            }),
            beforeExecution: () => {
              replaying = false;
            },
            beforeResponse: () => {
              replaying = true;
            },
          };
        },
      };
      this.middlewarePromise = initializeMiddleware({ client: this }).then(
        (regs) => [builtInLogger, ...regs]
      );
      this.middlewarePromise.catch(() => {
        this.middlewarePromise = undefined;
      });
    }
    return this.middlewarePromise;
  }

  public setEventKey(eventKey: string): void {
    this.eventKey = eventKey;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getEventKey(): string {
    return this.eventKey;
  }

  public warnMetadata(..._args: unknown[]): Promise<void> {
    return Promise.resolve();
  }

  public createFunction<
    const TTrigger extends TriggerOptions | readonly TriggerOptions[],
    THandler extends (
      ctx: MergeCtx<BaseHandlerCtx<TriggerEvent<TTrigger, TEvents>>, TResolvedCtx>
    ) => any,
    TFailureHandler extends (
      ctx: Omit<
        MergeCtx<BaseHandlerCtx<TriggerEvent<TTrigger, TEvents>>, TResolvedCtx>,
        keyof FailureEventArgs
      > &
        FailureEventArgs<TriggerEvent<TTrigger, TEvents>>
    ) => any = (
      ctx: Omit<
        MergeCtx<BaseHandlerCtx<TriggerEvent<TTrigger, TEvents>>, TResolvedCtx>,
        keyof FailureEventArgs
      > &
        FailureEventArgs<TriggerEvent<TTrigger, TEvents>>
    ) => any,
  >(
    options: FunctionOptions<TFailureHandler>,
    trigger: TTrigger,
    handler: THandler
  ): InngestFunction<
    FunctionOptions<TFailureHandler>,
    THandler,
    TFailureHandler,
    this,
    TMiddleware extends readonly InngestMiddleware.Any[] ? TMiddleware : readonly InngestMiddleware.Any[],
    TTrigger extends readonly TriggerOptions[] ? TTrigger : [TTrigger & TriggerOptions]
  > {
    const normalizedOpts = (
      typeof options === "string" ? { id: options } : options
    ) as FunctionOptions<TFailureHandler>;
    const normalizedTriggers = (
      Array.isArray(trigger) ? trigger : [trigger]
    ) as TTrigger extends readonly TriggerOptions[] ? TTrigger : [TTrigger & TriggerOptions];

    return new InngestFunction(
      this,
      normalizedOpts,
      normalizedTriggers,
      handler
    );
  }

  public async send(
    payload: EventPayload | EventPayload[],
    options?: { env?: string }
  ): Promise<{ ids: string[] }> {
    return this.sendWithTransport(payload, this.fetchImpl ?? globalThis.fetch, undefined, options?.env);
  }

  /** @internal Shared with the in-memory test transport. */
  public async sendWithTransport(payload: EventPayload | EventPayload[], transport: typeof globalThis.fetch = this.fetchImpl ?? globalThis.fetch, fn?: InngestFunction.Any, env = this.env) {
    // Sending is a single transport operation. Hooks must not suspend the
    // handler for a durable fetch after the event has already been accepted.
    return outsideHandler(() => this.deliverEvents(payload, transport, fn, env));
  }

  private async deliverEvents(
    payload: EventPayload | EventPayload[],
    transport: typeof globalThis.fetch,
    fn: InngestFunction.Any | undefined,
    env: string | undefined
  ) {
    let payloads = wireEvents(payload);

    // Run onSendEvent middleware hooks
    const initializedSendHooks: Array<
      Awaited<ReturnType<NonNullable<Awaited<ReturnType<InngestMiddleware.Any["init"]>>["onSendEvent"]>>>
    > = [];

    const registrations = await initializeMiddleware({ client: this });
    const scoped = fn ? await initializeMiddleware({ client: this, fn }) : [];
    for (const reg of [...registrations, ...scoped]) {
      if (reg.onSendEvent) {
        const hooks = await reg.onSendEvent();
        initializedSendHooks.push(hooks);
        if (hooks.transformInput) {
          const transformed = await hooks.transformInput({ payloads });
          if (transformed?.payloads) {
            payloads = transformed.payloads;
          }
        }
      }
    }

    for (const hooks of initializedSendHooks) {
      if (hooks.encryptPayloads) payloads = (await hooks.encryptPayloads({ payloads })).payloads;
    }

    const url = `${this.baseUrl}/e/${encodeURIComponent(this.eventKey || "local")}`;
    const res = await transport(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Inngest-SDK": SDK_HEADER,
        ...(env ? { "X-Inngest-Env": env } : {}),
      },
      body: JSON.stringify(payloads),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Vein event send failed (${res.status}): ${text}`);
    }

    const result = (await res.json()) as {
      ids?: unknown;
      status?: number;
      error?: string;
    };

    if (typeof result?.status === "number" && result.status >= 400) {
      throw new Error(
        `Vein event send failed (${result.status}): ${result.error ?? JSON.stringify(result)}`
      );
    }

    if (!Array.isArray(result?.ids)) {
      throw new Error(
        `Vein event send returned invalid response: missing ids array for ${payloads.length} submitted event(s)`
      );
    }

    if (payloads.length > 0 && result.ids.length !== payloads.length) {
      throw new Error(
        `Vein event send acknowledged ${result.ids.length} of ${payloads.length} submitted event(s)`
      );
    }

    const ids: string[] = [];
    const seenIds = new Map<string, string | undefined>();
    for (let i = 0; i < result.ids.length; i++) {
      const id = result.ids[i];
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new Error(
          `Vein event send returned empty or non-string event ID in acknowledgement`
        );
      }
      const expectedId = payloads[i]?.id;
      const trimmedExpected =
        typeof expectedId === "string" && expectedId.trim().length > 0
          ? expectedId
          : undefined;
      if (seenIds.has(id)) {
        const priorExpected = seenIds.get(id);
        if (trimmedExpected && trimmedExpected !== priorExpected) {
          throw new Error(
            `Vein event send acknowledged mismatched event ID at index ${i}: expected ${JSON.stringify(trimmedExpected)}, got ${JSON.stringify(id)}`
          );
        }
      } else {
        seenIds.set(id, trimmedExpected);
      }
      ids.push(id);
    }

    const normalizedResult = { ...result, ids };

    for (const hooks of initializedSendHooks.reverse()) {
      if (hooks.transformOutput) {
        await hooks.transformOutput({ result: normalizedResult });
      }
    }

    return { ids };
  }
}

export namespace Inngest {
  export type Any = Inngest<any, any>;
  export type CreateFunction<TClient extends Inngest.Any = Inngest.Any> =
    TClient["createFunction"];
}

export const fetch: typeof globalThis.fetch = (...args) => {
  const scope = _currentAsyncCtx();
  return scope?.inHandler && scope.step ? scope.step.fetch(...args) : globalThis.fetch(...args);
};
