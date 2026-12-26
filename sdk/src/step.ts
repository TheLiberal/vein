import {
  NonRetriableError,
  StepError,
  StepInterrupt,
  type StepOpcode,
} from "./errors.js";
import type {
  EventPayload,
  InvokeOpts,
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
  runId?: string;
  replayCount?: number;
}

export interface StepTurnController {
  step: StepTools;
  /**
   * Resolves with a `StepInterrupt` once all unmemoized step operations
   * initiated in the current synchronous/microtask turn have settled.
   */
  turnInterrupt: Promise<StepInterrupt>;
  /** Cancel the turn watcher when the handler finishes normally without new steps. */
  dispose(): void;
}

/**
 * Create a durable `step` toolset + parallel turn controller.
 *
 * Supports BOTH sequential steps AND parallel `Promise.all([step.run(...), step.run(...)])`:
 * - Memoized steps resolve immediately from `memoizedSteps` (0ms replay).
 * - Unmemoized steps started in the same microtask batch execute concurrently; once
 *   all of them settle, `turnInterrupt` resolves with the combined `StepOpcode[]` array
 *   so the Blood engine commits every parallel step in a single `206` round-trip.
 */
export function createStepTurn(ctx: StepRunnerContext): StepTurnController {
  const seenCounts = new Map<string, number>();
  const pendingOpcodes: StepOpcode[] = [];
  const pendingTasks: Promise<void>[] = [];
  let noRetry = false;
  let flushScheduled = false;
  let disposed = false;
  let resolveTurn!: (interrupt: StepInterrupt) => void;

  const turnInterrupt = new Promise<StepInterrupt>((resolve) => {
    resolveTurn = resolve;
  });

  function scheduleFlush() {
    if (flushScheduled || disposed) return;
    flushScheduled = true;
    // Allow all synchronous calls in `Promise.all([...])` to register before flushing
    queueMicrotask(async () => {
      if (disposed) return;
      if (pendingTasks.length > 0) {
        await Promise.allSettled(pendingTasks);
      }
      if (!disposed && pendingOpcodes.length > 0) {
        resolveTurn(new StepInterrupt(pendingOpcodes, noRetry));
      }
    });
  }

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

  const neverResolve = <T>(): Promise<T> => new Promise<T>(() => {});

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

      const task = (async () => {
        try {
          const result = await fn(...input);
          const serialized = result === undefined ? null : JSON.parse(JSON.stringify(result));
          pendingOpcodes.push({ op: "StepRun", id, name, data: serialized });
        } catch (err) {
          if (
            err instanceof NonRetriableError ||
            (err instanceof Error && (err as any).noRetry === true)
          ) {
            noRetry = true;
          }
          const errObj =
            err instanceof Error
              ? { name: err.name, message: err.message, stack: err.stack }
              : { name: "Error", message: String(err) };
          pendingOpcodes.push({ op: "StepError", id, name, error: errObj });
        }
      })();

      pendingTasks.push(task);
      scheduleFlush();
      return neverResolve<StepReturn<Awaited<T>>>();
    },

    async sleep(idOrOptions: StepIdOrOptions, duration: TimeStr | number): Promise<void> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) return;

      pendingOpcodes.push({
        op: "Sleep",
        id,
        name,
        opts: { duration: durationToString(duration) },
      });
      scheduleFlush();
      return neverResolve<void>();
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

      pendingOpcodes.push({
        op: "Sleep",
        id,
        name,
        opts: { duration: iso },
      });
      scheduleFlush();
      return neverResolve<void>();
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
        (opts.match != null ? `event.${opts.match} == async.${opts.match}` : undefined);

      pendingOpcodes.push({
        op: "WaitForEvent",
        id,
        name,
        opts: {
          event: opts.event,
          timeout: durationToString(opts.timeout),
          // Older engines only read "if". Tell newer engines which grammar to use.
          ...(ifExpr != null ? { if: ifExpr, conditionKind: opts.if != null ? "if" : "match" } : {}),
        },
      });
      scheduleFlush();
      return neverResolve<TEvent | null>();
    },

    async sendEvent(
      idOrOptions: StepIdOrOptions,
      payload: EventPayload | EventPayload[]
    ): Promise<{ ids: string[] }> {
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const occ = seenCounts.get(rawId) ?? 0;
      const id = nextId(rawId);
      if (hasMemoized(id)) {
        return unwrapMemoized(id);
      }

      const task = (async () => {
        try {
          const rawPayloads = Array.isArray(payload) ? payload : [payload];
          const payloads = rawPayloads.map((p, idx) => {
            if (typeof p.id === "string" && p.id.trim().length > 0) {
              return p;
            }
            if (ctx.runId && typeof ctx.replayCount === "number") {
              return {
                ...p,
                id: `${ctx.runId}:g${ctx.replayCount}:${encodeURIComponent(rawId)}#${occ}:${idx}`,
              };
            }
            return p;
          });
          const res = await ctx.sendEvents(payloads);
          pendingOpcodes.push({ op: "StepRun", id, name, data: res });
        } catch (err) {
          if (
            err instanceof NonRetriableError ||
            (err instanceof Error && (err as any).noRetry === true)
          ) {
            noRetry = true;
          }
          const errObj =
            err instanceof Error
              ? { name: err.name, message: err.message, stack: err.stack }
              : { name: "Error", message: String(err) };
          pendingOpcodes.push({ op: "StepError", id, name, error: errObj });
        }
      })();
      pendingTasks.push(task);
      scheduleFlush();
      return neverResolve<{ ids: string[] }>();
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

      pendingOpcodes.push({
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
      });
      scheduleFlush();
      return neverResolve<any>();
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

  return {
    step: stepTools,
    turnInterrupt,
    dispose() {
      disposed = true;
    },
  };
}

export function createStepTools(ctx: StepRunnerContext): StepTools {
  return createStepTurn(ctx).step;
}
