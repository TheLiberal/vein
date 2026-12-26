// Ultra-fast, flat TypeScript type definitions for Vein SDK.
// 100% drop-in compatible with `inngest` v3.x while avoiding deeply nested
// recursive Combine/Simplify/JsonifyObject instantiations that slow down tsc/tsrs.

import type { Inngest } from "./client.js";
import type { InngestFunction } from "./function.js";
import type { InngestMiddleware } from "./middleware.js";

// ── Time & Duration ──────────────────────────────────────────────────────────

export type TimeStr =
  | `${number}ms`
  | `${number}s`
  | `${number}m`
  | `${number}h`
  | `${number}d`
  | `${number}w`
  | (string & {});

// JSON omits unsupported object properties but writes null in arrays and for void steps.
type Omitted = void | symbol | ((...args: any[]) => any);
type IsAny<T> = 0 extends 1 & T ? true : false;
type JsonObject<T> = {
  [K in keyof T as K extends symbol ? never : unknown extends T[K] ? K :
    [Extract<T[K], Omitted>] extends [never] ? undefined extends T[K] ? never : K : never]:
      Jsonify<T[K]>
} & {
  [K in keyof T as K extends symbol ? never : unknown extends T[K] ? never : [T[K]] extends [Omitted] ? never :
    undefined extends T[K] ? K : [Extract<T[K], Omitted>] extends [never] ? never : K]?:
      Jsonify<Exclude<T[K], Omitted>>
};

type Flatten<T> = { [K in keyof T]: T[K] };

export type Jsonify<T> = IsAny<T> extends true ? any
  : T extends string | number | boolean | null ? T
  : T extends Date ? string
  : T extends Omitted ? null
  : T extends bigint ? never
  : T extends { toJSON(): infer U } ? Jsonify<U>
  : T extends readonly unknown[]
    ? number extends T["length"] ? Jsonify<T[number]>[] : { -readonly [K in keyof T]: Jsonify<T[K]> }
  : T extends object ? Flatten<JsonObject<T>>
  : T;

export type StepReturn<T> = Jsonify<T>;

// ── Events ───────────────────────────────────────────────────────────────────

export interface EventPayload<TData = any> {
  name: string;
  data: TData;
  id?: string;
  ts?: number;
  user?: Record<string, any>;
  v?: string;
}

export type EventsFromRecord<T extends Record<string, any>> = {
  [K in keyof T & string]: T[K] extends { data: infer D }
    ? EventPayload<D> & { name: K }
    : EventPayload<T[K]> & { name: K };
};

export interface CancelledEventPayload<
  TEvent extends EventPayload = EventPayload,
> {
  name: "inngest/function.cancelled";
  data: {
    function_id: string;
    run_id: string;
    correlation_id?: string;
    event: TEvent;
    events?: TEvent[];
  };
  id?: string;
  ts?: number;
  user?: Record<string, any>;
  v?: string;
}

export interface FailureEventPayload<
  TEvent extends EventPayload = EventPayload,
> {
  name: "inngest/function.failed";
  data: {
    function_id: string;
    run_id: string;
    error: {
      name: string;
      message: string;
      stack?: string;
      cause?: import("./errors.js").SerializedError;
    };
    event: TEvent;
    events?: TEvent[];
  };
  id?: string;
  ts?: number;
  user?: Record<string, any>;
  v?: string;
}

export interface FailureEventArgs<
  TEvent extends EventPayload = EventPayload,
> {
  event: FailureEventPayload<TEvent>;
  error: Error;
}

// ── Logger ───────────────────────────────────────────────────────────────────

export interface Logger {
  info(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
  debug(...args: any[]): void;
  child?(bindings: Record<string, any>): Logger;
  flush?(): Promise<void> | void;
}

// ── Step Tools ───────────────────────────────────────────────────────────────

export type StepIdOrOptions = string | { id: string; name?: string };

export interface WaitForEventOpts {
  event: string;
  timeout: TimeStr | number | Date;
  if?: string;
  match?: string;
}

export interface InvokeOpts<TFn = any> {
  function: TFn;
  data?: any;
  user?: Record<string, any>;
  v?: string;
  timeout?: TimeStr | number;
}

export interface StepTools {
  run<T>(
    idOrOptions: StepIdOrOptions,
    fn: (...args: any[]) => Promise<T> | T,
    ...input: any[]
  ): Promise<StepReturn<Awaited<T>>>;
  sleep(idOrOptions: StepIdOrOptions, duration: TimeStr | number): Promise<void>;
  sleepUntil(idOrOptions: StepIdOrOptions, time: Date | string | number): Promise<void>;
  waitForEvent<TEvent extends EventPayload = EventPayload>(
    idOrOptions: StepIdOrOptions,
    opts: WaitForEventOpts
  ): Promise<TEvent | null>;
  sendEvent(
    idOrOptions: StepIdOrOptions,
    payload: EventPayload | EventPayload[]
  ): Promise<{ ids: string[] }>;
  invoke<TFn = any>(
    idOrOptions: StepIdOrOptions,
    opts: InvokeOpts<TFn>
  ): Promise<TFn extends InngestFunction<any, infer H, any, any, any, any> ? Jsonify<Awaited<ReturnType<H>>> : any>;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  ai: {
    /** Runs a client-side provider callback once per durable step. */
    infer<TModel, T>(id: string, opts: {
      model: TModel;
      run: (this: { model: TModel }) => T | Promise<T>;
    }): Promise<StepReturn<Awaited<T>>>;
    infer<T>(id: string, opts: { run: () => T | Promise<T> }): Promise<StepReturn<Awaited<T>>>;
    wrap<T>(id: string, fn: (...args: any[]) => Promise<T> | T, ...args: any[]): Promise<StepReturn<Awaited<T>>>;
  };
}

// ── Function Triggers & Options ──────────────────────────────────────────────

export type EventTrigger = {
  event: string;
  if?: string;
  cron?: never;
};

export type CronTrigger = {
  cron: string;
  event?: never;
  if?: never;
};

export type TriggerOptions = EventTrigger | CronTrigger;

export interface ConcurrencyOption {
  limit: number;
  key?: string;
  scope?: "fn" | "env" | "account";
}

export interface ThrottleOption {
  limit: number;
  period: TimeStr;
  burst?: number;
  key?: string;
}

export interface DebounceOption {
  period: TimeStr;
  key?: string;
  timeout?: TimeStr;
}

export interface RateLimitOption {
  limit: number;
  period: TimeStr;
  key?: string;
}

export interface BatchEventsOption {
  maxSize: number;
  timeout: TimeStr;
  key?: string;
  if?: string;
}

export interface CancelOnOption {
  event: string;
  if?: string;
  match?: string;
  timeout?: TimeStr | number;
}

export interface PriorityOption {
  run: string;
}

export interface TimeoutsOption {
  start?: TimeStr;
  finish?: TimeStr;
}

export interface SingletonOption {
  key?: string;
  mode: "skip" | "cancel";
}

export interface FunctionOptions<
  TFailureHandler = any,
> {
  id: string;
  name?: string;
  retries?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | number;
  concurrency?: number | ConcurrencyOption | ConcurrencyOption[];
  throttle?: ThrottleOption;
  debounce?: DebounceOption;
  rateLimit?: RateLimitOption;
  batchEvents?: BatchEventsOption;
  cancelOn?: CancelOnOption[];
  singleton?: SingletonOption;
  idempotency?: string;
  priority?: PriorityOption;
  timeouts?: TimeoutsOption;
  onFailure?: TFailureHandler;
  triggers?: TriggerOptions[];
  middleware?: readonly InngestMiddleware.Any[];
}

// ── Middleware Lifecycle Types (Flat, Zero-Recursion) ────────────────────────

export interface SendEventHookInput {
  payloads: EventPayload[];
}

export interface SendEventHookOutput {
  result: { ids: string[]; [key: string]: any };
}

export interface FunctionRunHookArgs {
  ctx: {
    event: EventPayload;
    events: EventPayload[];
    runId: string;
    attempt: number;
    maxAttempts?: number;
    logger: Logger;
    step: StepTools;
    [key: string]: any;
  };
  fn: InngestFunction.Any;
  steps: any;
  reqArgs: readonly any[];
}

export interface FunctionRunTransformInputArgs {
  ctx: Record<string, any>;
  fn: InngestFunction.Any;
  steps: any;
  reqArgs?: readonly any[];
}

export interface FunctionRunTransformOutputArgs {
  result: {
    data?: any;
    error?: any;
  };
  step?: any;
}

export interface MiddlewareRunHooks<TCtx extends Record<string, any> = Record<string, any>> {
  /** @internal */
  stepCodec?: import("./step.js").StepCodec;
  transformInput?: (
    args: FunctionRunTransformInputArgs
  ) =>
    | Promise<{ ctx?: TCtx; steps?: Record<string, any> } | void>
    | { ctx?: TCtx; steps?: Record<string, any> }
    | void;
  beforeMemoization?: () => Promise<void> | void;
  afterMemoization?: () => Promise<void> | void;
  beforeExecution?: () => Promise<void> | void;
  afterExecution?: () => Promise<void> | void;
  transformOutput?: (
    args: FunctionRunTransformOutputArgs
  ) =>
    | Promise<{ result?: { data?: any; error?: any } } | void>
    | { result?: { data?: any; error?: any } }
    | void;
  beforeResponse?: () => Promise<void> | void;
  finished?: (args: { result: { data?: any; error?: any } }) => Promise<void> | void;
}

export interface MiddlewareSendHooks {
  /** @internal Runs after all client and function input transformations. */
  encryptPayloads?: (args: SendEventHookInput) => Promise<{ payloads: EventPayload[] }>;
  transformInput?: (
    args: SendEventHookInput
  ) => Promise<{ payloads?: EventPayload[] } | void> | { payloads?: EventPayload[] } | void;
  transformOutput?: (
    args: SendEventHookOutput
  ) => Promise<void> | void;
}

export interface MiddlewareRegisterReturn<TCtx extends Record<string, any> = Record<string, any>> {
  onFunctionRun?: (
    args: FunctionRunHookArgs
  ) => Promise<MiddlewareRunHooks<TCtx>> | MiddlewareRunHooks<TCtx>;
  onSendEvent?: () => Promise<MiddlewareSendHooks> | MiddlewareSendHooks;
}

export interface MiddlewareInitArgs {
  client: Inngest.Any;
  fn?: InngestFunction.Any;
}

export type MiddlewareRegisterFn<
  TReturn extends MiddlewareRegisterReturn = MiddlewareRegisterReturn,
> = (args: MiddlewareInitArgs) => Promise<TReturn> | TReturn;

export interface MiddlewareOptions<
  TReturn extends MiddlewareRegisterReturn = MiddlewareRegisterReturn,
> {
  name: string;
  init: MiddlewareRegisterFn<TReturn>;
}

// ── O(1) Flat Middleware Context Extraction ──────────────────────────────────
// Instead of recursive Combine<A, B> over a tuple, extract the union of all
// middleware ctx outputs in a single step and intersect them once.

type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
  k: infer I
) => void
  ? I
  : never;

type SingleMiddlewareCtx<M> = M extends { init: (...args: any[]) => infer TInitRet }
  ? NonNullable<Awaited<TInitRet>> extends { onFunctionRun?: (...args: any[]) => infer R }
    ? NonNullable<Awaited<R>> extends { transformInput?: (...args: any[]) => infer TI }
      ? NonNullable<Awaited<TI>> extends { ctx?: infer C }
        ? C extends Record<string, any>
          ? string extends keyof C
            ? {}
            : C
          : {}
        : {}
      : {}
    : {}
  : {};

export type MiddlewareCtx<
  TMiddleware extends readonly InngestMiddleware.Any[] | undefined,
> = TMiddleware extends readonly InngestMiddleware.Any[]
  ? [TMiddleware[number]] extends [never]
    ? {}
    : UnionToIntersection<SingleMiddlewareCtx<TMiddleware[number]>>
  : {};

// Override base keys (like `logger`) cleanly without deep Simplify recursion:
export type BaseHandlerCtx<TEvent extends EventPayload = EventPayload> = {
  event: TEvent;
  events: [TEvent, ...TEvent[]];
  step: StepTools;
  logger: Logger;
  runId: string;
  attempt: number;
  maxAttempts?: number;
};

export type MergeCtx<Base, Ext> = Omit<Base, keyof Ext> & Ext;

// ── Handler & Helper Type Utilities (Matching Inngest v3 Public Surface) ─────

export type Handler<
  TClient extends Inngest.Any = Inngest.Any,
  TTriggers extends TriggersFromClient<TClient> = TriggersFromClient<TClient>,
  TOverrides extends Record<string, unknown> = {},
> = (ctx: MergeCtx<GetFunctionInput<TClient, TTriggers>, TOverrides>) => unknown;

export namespace Handler {
  export type Any = (args: any) => any;
}

export type GetEvents<
  TClient,
  _TIncludeInternal extends boolean = false,
> = TClient extends Inngest<infer _M, infer TEvents>
  ? TEvents
  : Record<string, EventPayload>;

export type GetStepTools<TClient = any, TTrigger extends string = string> = StepTools;

export type GetFunctionInput<
  TClient,
  TTrigger extends string = string,
> = TClient extends Inngest<infer _M, infer TEvents, infer TResolvedCtx>
  ? MergeCtx<
      BaseHandlerCtx<
        TTrigger extends keyof TEvents
          ? TEvents[TTrigger] extends EventPayload
            ? TEvents[TTrigger]
            : EventPayload & { name: TTrigger }
          : EventPayload & { name: TTrigger }
      >,
      TResolvedCtx
    >
  : BaseHandlerCtx<EventPayload>;

type FunctionOutput<T> = [T] extends [never] ? null : T;

export type GetFunctionOutput<TFn> = TFn extends InngestFunction<
  any,
  infer THandler,
  any,
  any,
  any,
  any
>
  ? FunctionOutput<Jsonify<Awaited<ReturnType<THandler>>>>
  : never;

export type IncomingOp = Record<string, any>;
export type TriggersFromClient<TClient = any> = keyof GetEvents<TClient> & string;
export type BaseContext<TClient = any, TTriggers = any> = BaseHandlerCtx<EventPayload>;

export type ClientOptions<
  TMiddleware extends readonly InngestMiddleware.Any[] | undefined = undefined,
  TSchemas = any,
> = {
  id: string;
  name?: string;
  eventKey?: string;
  baseUrl?: string;
  isDev?: boolean;
  env?: string;
  appVersion?: string;
  logger?: Logger;
  schemas?: TSchemas;
  middleware?: TMiddleware;
  fetch?: typeof globalThis.fetch;
};
