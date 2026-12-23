import {
  NonRetriableError,
  StepError,
  StepInterrupt,
  type StepOpcode,
} from "./errors.js";
import type {
  EventPayload,
  InvokeOpts,
  Jsonify,
  StepIdOrOptions,
  StepReturn,
  StepTools,
  TimeStr,
  WaitForEventOpts,
} from "./types.js";

function normalizeStepId(idOrOptions: StepIdOrOptions): { id: string; name: string } {
  if (typeof idOrOptions === "string") {
    return { id: idOrOptions, name: idOrOptions };
  }
  return { id: idOrOptions.id, name: idOrOptions.name ?? idOrOptions.id };
}

function durationToString(d: TimeStr | number | Date): string {
  if (d instanceof Date) return d.toISOString();
  if (typeof d === "number") return `${Math.max(0, Math.floor(d))}ms`;
  return String(d);
}

export interface StepRunnerContext {
  memoizedSteps: Record<string, any>;
  sendEvents: (payloads: EventPayload[]) => Promise<{ ids: string[] }>;
  appId: string;
}

/**
 * Create a durable `step` toolset bound to a single execution turn.
 *
 * Replay semantics:
 * - Every `step.*` call gets a deterministic ID (`rawId`, or `rawId:N` if invoked repeatedly).
 * - If `memoizedSteps` already has that ID, the cached value is returned immediately (0ms replay).
 * - Otherwise, the step executes (for `step.run` / `step.sendEvent`) or emits a suspension opcode
 *   (`Sleep`, `WaitForEvent`, `InvokeFunction`) and throws `StepInterrupt` so the Blood engine
 *   commits the opcode atomically to SQLite WAL before re-invoking the next turn.
 */
export function createStepTools(ctx: StepRunnerContext): StepTools {
  const seenCounts = new Map<string, number>();

  function nextId(rawId: string): string {
    const count = seenCounts.get(rawId) ?? 0;
    seenCounts.set(rawId, count + 1);
    return count === 0 ? rawId : `${rawId}:${count}`;
  }

  function hasMemoized(id: string): boolean {
    return Object.prototype.hasOwnProperty.call(ctx.memoizedSteps, id);
  }

  function unwrapMemoized(id: string): any {
    const val = ctx.memoizedSteps[id];
    if (val && typeof val === "object" && "error" in val && val.error) {
      const errObj = val.error;
      throw new StepError(errObj.message ?? "Step failed", id, errObj);
    }
    if (val && typeof val === "object" && "data" in val && Object.keys(val).length === 1) {
      return val.data;
    }
    return val;
  }

  const stepTools: StepTools = {
    async run<T>(
      idOrOptions: StepIdOrOptions,
      fn: (...args: any[]) => Promise<T> | T,
      ...input: any[]
    ): Promise<StepReturn<Awaited<T>>> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);

      if (hasMemoized(id)) {
        return unwrapMemoized(id);
      }

      try {
        const result = await fn(...input);
        const serialized = result === undefined ? null : JSON.parse(JSON.stringify(result));
        const op: StepOpcode = {
          op: "StepRun",
          id,
          name,
          data: serialized,
        };
        throw new StepInterrupt([op]);
      } catch (err) {
        if (err instanceof StepInterrupt) throw err;
        const isNonRetriable =
          err instanceof NonRetriableError ||
          (err instanceof Error && (err as any).noRetry === true);
        const errObj =
          err instanceof Error
            ? { name: err.name, message: err.message, stack: err.stack }
            : { name: "Error", message: String(err) };
        const op: StepOpcode = {
          op: "StepError",
          id,
          name,
          error: errObj,
        };
        throw new StepInterrupt([op], isNonRetriable);
      }
    },

    async sleep(idOrOptions: StepIdOrOptions, duration: TimeStr | number): Promise<void> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) return;

      throw new StepInterrupt([
        {
          op: "Sleep",
          id,
          name,
          opts: { duration: durationToString(duration) },
        },
      ]);
    },

    async sleepUntil(idOrOptions: StepIdOrOptions, time: Date | string | number): Promise<void> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) return;

      const iso =
        time instanceof Date
          ? time.toISOString()
          : typeof time === "number"
            ? new Date(time).toISOString()
            : String(time);

      throw new StepInterrupt([
        {
          op: "Sleep",
          id,
          name,
          opts: { duration: iso },
        },
      ]);
    },

    async waitForEvent<TEvent extends EventPayload = EventPayload>(
      idOrOptions: StepIdOrOptions,
      opts: WaitForEventOpts
    ): Promise<TEvent | null> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) {
        return ctx.memoizedSteps[id] ?? null;
      }

      const ifExpr =
        opts.if ??
        (opts.match ? `event.${opts.match} == async.${opts.match}` : undefined);

      throw new StepInterrupt([
        {
          op: "WaitForEvent",
          id,
          name,
          opts: {
            event: opts.event,
            timeout: durationToString(opts.timeout),
            ...(ifExpr ? { if: ifExpr } : {}),
          },
        },
      ]);
    },

    async sendEvent(
      idOrOptions: StepIdOrOptions,
      payload: EventPayload | EventPayload[]
    ): Promise<{ ids: string[] }> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) {
        return unwrapMemoized(id);
      }

      const payloads = Array.isArray(payload) ? payload : [payload];
      const res = await ctx.sendEvents(payloads);
      throw new StepInterrupt([
        {
          op: "StepRun",
          id,
          name,
          data: res,
        },
      ]);
    },

    async invoke<TFn = any>(
      idOrOptions: StepIdOrOptions,
      opts: InvokeOpts<TFn>
    ): Promise<any> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) {
        return unwrapMemoized(id);
      }

      const targetFn = opts.function as any;
      const fnId =
        typeof targetFn === "string"
          ? targetFn
          : typeof targetFn?.id === "function"
            ? targetFn.id(ctx.appId)
            : targetFn?.opts?.id ?? String(targetFn);

      throw new StepInterrupt([
        {
          op: "InvokeFunction",
          id,
          name,
          opts: {
            function_id: fnId,
            payload: {
              data: opts.data ?? {},
              ...(opts.user ? { user: opts.user } : {}),
              ...(opts.v ? { v: opts.v } : {}),
            },
            ...(opts.timeout ? { timeout: durationToString(opts.timeout) } : {}),
          },
        },
      ]);
    },

    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      return globalThis.fetch(input, init);
    },

    ai: {
      async infer(id: string, opts: Record<string, any>): Promise<any> {
        return stepTools.run(id, async () => opts);
      },
      async wrap<T>(
        id: string,
        fn: (...args: any[]) => Promise<T> | T,
        ...args: any[]
      ): Promise<Awaited<T>> {
        return stepTools.run(id, fn, ...args) as Promise<Awaited<T>>;
      },
    },
  };

  return stepTools;
}
