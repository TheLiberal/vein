import { outsideHandler, withExecutingStep } from "./experimental.js";
import { durationMs } from "./duration.js";
import { copyInput } from "./callback-input.js";
import { isRecord, wireEvents } from "./inputs.js";
import { InngestExecutionV1 } from "./internals.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  NonRetriableError,
  describeError,
  replayedStepIds,
  legacyDiagnostics,
  safeInstanceOf,
  readRetryAfter,
  isTerminalError,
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

// Replay scheduling must keep advancing when tests freeze the workflow clock.
const fallbackTimer = globalThis.setTimeout.bind(globalThis);

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    let channel: MessageChannel;
    try {
      // Some Edge runtimes expose a constructor stub that always throws.
      channel = new MessageChannel();
    } catch {
      fallbackTimer(resolve, 0);
      return;
    }
    const { port1, port2 } = channel;
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    try {
      port2.postMessage(null);
    } catch {
      port1.close();
      port2.close();
      fallbackTimer(resolve, 0);
    }
  });
}

// Capture inputs now, but surface preparation errors through the same step
// error path as a rejected network operation.
function snapshot<T>(prepare: () => T): () => T {
  try {
    const value = prepare();
    return () => value;
  } catch (error) {
    return () => { throw error; };
  }
}

// Keep runtime options such as Bun proxy, Node dispatcher and Next cache
// settings on the fetch call. Request alone does not retain those options.
function captureFetch(input: string | URL | Request, init?: RequestInit): [string | URL | Request, RequestInit?] {
  if (!init) return [input instanceof Request ? new Request(input) : copyInput(input)];
  const options: RequestInit & Record<string, unknown> = { ...init };
  // RequestInit is a Web IDL dictionary. Its properties can be inherited
  // getters, including runtime-specific network routing options.
  for (const key of [
    "method", "headers", "body", "signal", "credentials", "redirect", "mode", "cache",
    "referrer", "referrerPolicy", "integrity", "keepalive", "priority", "duplex", "window",
    "proxy", "tls", "dispatcher", "next", "cf", "unix", "decompress", "verbose",
  ]) {
    if (!Object.hasOwn(options, key) && key in init) options[key] = Reflect.get(init, key);
  }
  // Copy mutable option bags but retain opaque handles such as dispatchers,
  // signals, sockets and streams by identity.
  for (const key of ["next", "proxy", "tls", "cf"]) {
    if (Object.hasOwn(options, key)) options[key] = copyInput(options[key]);
  }
  if (options.headers) options.headers = new Headers(options.headers);
  const body = options.body;
  if (ArrayBuffer.isView(body)) {
    options.body = new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
  } else if (body instanceof ArrayBuffer) {
    options.body = body.slice(0);
  } else if (body instanceof URLSearchParams) {
    options.body = new URLSearchParams(body);
  } else if (body instanceof FormData) {
    const form = new FormData();
    body.forEach((value, key) => form.append(key, value));
    options.body = form;
  }
  if (input instanceof Request) {
    // Apply overrides before transferring a body. A replacement leaves the
    // original request reusable. Forward runtime extensions separately.
    const request = new Request(input, options);
    const { method, headers, body, ...extensions } = options;
    return [request, extensions];
  }
  return [copyInput(input), options];
}

// Both module loaders must observe the same async scope.
const storageKey = Symbol.for("@vein-dev/sdk/step/v1");
const registry = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<StepRunnerContext> };
const activeStep = registry[storageKey] ??= new AsyncLocalStorage<StepRunnerContext>();

function requireNonBlank(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new NonRetriableError(`${field} must be a non-blank string`);
}

function normalizeStepId(idOrOptions: StepIdOrOptions): { id: string; name: string } {
  const id = typeof idOrOptions === "string" ? idOrOptions : idOrOptions?.id;
  requireNonBlank(id, "Step ID");
  return { id, name: typeof idOrOptions === "string" ? id : idOrOptions.name ?? id };
}

function deadlineString(date: Date): string {
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) {
    throw new NonRetriableError("Invalid step deadline");
  }
  return new Date(date.getTime()).toISOString();
}

function durationToString(d: TimeStr | number | Date): string {
  if (d instanceof Date) return deadlineString(d);
  if (typeof d === "number") {
    if (!Number.isSafeInteger(Math.floor(d))) throw new NonRetriableError("Invalid step duration");
    return `${Math.max(0, Math.floor(d))}ms`;
  }
  // Accept the engine's compound units and convert decimal segments to milliseconds.
  if (typeof d !== "string") throw new NonRetriableError("Invalid step duration");
  const text = d.trim();
  const ms = durationMs(text);
  if (ms === undefined) throw new NonRetriableError("Invalid step duration");
  return /^\d+[a-z]+$/.test(text) ? text : `${Math.round(ms)}ms`;
}

function validEnvelope(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const keys = Object.keys(entry);
  if (keys.length === 1) {
    return Object.hasOwn(entry, "data") ||
      (Object.hasOwn(entry, "error") && typeof entry.error?.message === "string");
  }
  if (keys.length === 2 && typeof entry.type === "string") {
    return (entry.type === "data" && Object.hasOwn(entry, "data")) ||
      (entry.type === "error" && Object.hasOwn(entry, "error") && typeof entry.error?.message === "string");
  }
  return false;
}

export function validStepMap(steps: unknown): boolean {
  return isRecord(steps) && Object.values(steps).every(validEnvelope);
}

export interface StepRunnerContext {
  memoizedSteps: Record<string, any>;
  sendEvents: (payloads: EventPayload[]) => Promise<{ ids: string[] }>;
  appId: string;
  runId?: string;
  replayCount?: number;
  legacyStepIds?: boolean;
  finalAttempt?: boolean;
  requestedRunStep?: string;
  discoverParallel?: boolean;
}

export interface StepCodec {
  encode(id: string, data: unknown): Promise<unknown>;
  decode(id: string, data: unknown): Promise<any>;
  event(event: EventPayload): Promise<EventPayload>;
}

export const handlerFailureId = "__vein:handler";

export interface StepTurnController {
  readonly replaying: boolean;
  readonly failures: Map<string, unknown>;
  setSteps(steps: Record<string, any>): void;
  setCodec(codec: StepCodec): void;
  step: StepTools;
  /**
   * Resolves with a `StepInterrupt` once all unmemoized step operations
   * initiated in the current synchronous/microtask turn have settled.
   */
  turnInterrupt: Promise<StepInterrupt>;
  /** Preserve writes already released before the handler settled. */
  readonly started: Promise<StepOpcode[]> | undefined;
  batchResult(ops: StepOpcode[], handlerError?: unknown): StepInterrupt;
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
  return makeStepTurn(ctx, true);
}

function makeStepTurn(ctx: StepRunnerContext, managed: boolean): StepTurnController {
  const seenCounts = new Map<string, number>();
  const pendingTasks: Promise<StepOpcode>[] = [];
  const plannedRuns: Array<{ id: string; name: string }> = [];
  let started: Promise<StepOpcode[]> | undefined;
  let releaseTasks!: () => void;
  const ready = new Promise<void>(resolve => { releaseTasks = resolve; });
  let batchClosed = false;
  const terminalFailures = new Set<string>();
  let retryAfter: string | undefined;
  let retryDeadline: number | undefined;
  let flushScheduled = false;
  let disposed = false;
  let resolveTurn!: (interrupt: StepInterrupt) => void;

  let rejectTurn!: (error: unknown) => void;
  const turnInterrupt = new Promise<StepInterrupt>((resolve, reject) => {
    rejectTurn = reject;
    resolveTurn = resolve;
  });

  // Ordinary memoized work always resumes before a control continuation.
  let pendingControl: StepOpcode | undefined;
  const controlContinuations: Array<() => void> = [];

  function scheduleFlush() {
    if (flushScheduled || disposed) return;
    flushScheduled = true;
    void Promise.resolve().then(flush).catch(error => {
      disposed = true;
      rejectTurn(error);
    });
  }

  async function flush() {
    while (!disposed) {
      const observed = replayQueue;
      await observed;
      // Let sibling microtasks register replay reads before starting writes.
      await yieldToEventLoop();
      if (disposed) return;
      if (observed !== replayQueue) continue;
      // Drain completed controls in registration order, including those
      // discovered during replay after a sibling requested a new sleep.
      const resume = controlContinuations.shift();
      if (!resume) break;
      resume();
    }
    if (disposed) return;
    // Fresh callbacks can unlock more ready work on replay. Only block
    // on a sleep, wait or child once all runnable branches have drained.
    if (!pendingTasks.length && !pendingControl) {
      flushScheduled = false;
      return;
    }
    if (ctx.discoverParallel && (pendingTasks.length > 1 || (pendingTasks.length >= 1 && pendingControl))) {
      disposed = true;
      const ops: StepOpcode[] = [
        ...plannedRuns.map(({ id, name }) => ({ op: "Step" as const, id, name })),
        ...(pendingControl ? [pendingControl] : []),
      ];
      resolveTurn(new StepInterrupt(ops));
      return;
    }
    if (pendingTasks.length) {
      started = Promise.all(pendingTasks);
      releaseTasks();
    }
    const opcodes = started ? await started : [pendingControl!];
    if (disposed) return;
    disposed = true;
    resolveTurn(new StepInterrupt(opcodes));
  }

  function batchResult(opcodes: StepOpcode[], handlerError?: unknown) {
    opcodes = opcodes.map(op => op.op === "StepError" && failures.has(op.id)
      ? recordFailure(op.id, op.name, failures.get(op.id)) : op);
    // The engine commits successes before processing errors. User IDs cannot
    // collide with the reserved ID for a rejected handler.
    if (handlerError !== undefined) {
      opcodes = [...opcodes, recordFailure(handlerFailureId, "Handler", handlerError)];
    }
    // Both consumers use the first failure. Prioritize the error that stops
    // retries, preserving registration order within each group.
    // A terminal step is memoized independently of retryable siblings.
    // Handler failures have no durable await to resume.
    if (handlerError === undefined) {
      for (const op of opcodes) {
        if (op.op === "StepError" && (ctx.finalAttempt || terminalFailures.has(op.id))) {
          op.replayError = true;
        }
      }
    }
    const noRetry = terminalFailures.size > 0 && (handlerError !== undefined ||
      !opcodes.some(op => op.op === "StepError" && !op.replayError));
    if (noRetry) {
      opcodes.sort((a, b) => Number(terminalFailures.has(b.id)) - Number(terminalFailures.has(a.id)));
    }
    return new StepInterrupt(opcodes, noRetry, retryAfter, retryDeadline);
  }

  function matchesTarget(stepId: string): boolean {
    if (!ctx.requestedRunStep) return true;
    return stepId === ctx.requestedRunStep || InngestExecutionV1._internals.hashId(stepId) === ctx.requestedRunStep;
  }

  function control(op: StepOpcode) {
    if (!matchesTarget(op.id)) return;
    if (!managed) throw new StepInterrupt([op]);
    // The engine commits only the first control from a turn.
    if (batchClosed || pendingControl) return;
    pendingControl = op;
    scheduleFlush();
  }

  function resumeControl<T>(read: () => T | Promise<T>): Promise<T> {
    // Capture registration order before decoding. A caught child failure must
    // resume in the same position as a successful child result.
    return new Promise<T>((resolve, reject) => {
      // Reserve the slot synchronously even when reading an error envelope.
      const outcome = (async () => read())().then(
        value => () => resolve(value),
        error => () => reject(error)
      );
      pendingReplays++;
      controlContinuations.push(() => { void outcome.then(complete => {
        pendingReplays--;
        complete();
      }); });
      scheduleFlush();
    });
  }

  function enqueue(task: () => Promise<StepOpcode>) {
    // Only execute the first wave of fresh callbacks. A branch whose prerequisite
    // succeeded on a previous attempt must not claim the next occurrence before
    // a sibling has retried its failed prerequisite.
    if (batchClosed) return;
    if (!pendingTasks.length) void Promise.resolve().then(() => { batchClosed = true; });
    // Register the continuation in the caller's async context. The flush
    // releases the batch only after replay validation has finished.
    pendingTasks.push(ready.then(task));
    scheduleFlush();
  }

  function recordFailure(id: string, name: string, err: unknown): StepOpcode {
    if (isTerminalError(err) || (id === handlerFailureId && safeInstanceOf(err, StepError))) {
      terminalFailures.add(id);
    }
    const error = describeError(err);
    const { seconds, deadlineMs } = readRetryAfter(err, error.name);
    if (deadlineMs !== undefined) retryDeadline = Math.max(retryDeadline ?? deadlineMs, deadlineMs);
    if (seconds && Number(seconds) > Number(retryAfter ?? 0)) retryAfter = seconds;
    return { op: "StepError", id, name, error };
  }

  // Keep raw errors private until every sibling settles and middleware
  // has transformed the failures. Only batchResult builds wire diagnostics.
  const failures = new Map<string, unknown>();
  function stepFailure(id: string, name: string, error: unknown): StepOpcode {
    failures.set(id, error ?? new Error("Step failed without an error"));
    return { op: "StepError", id, name };
  }

  let fetchCount = 0;
  const legacyIds = ctx.legacyStepIds ? new Set<string>() : undefined;
  function legacyKey(rawId: string, count: number) {
    const old = count === 0 ? rawId : `${rawId}:${count}`;
    return old.startsWith("__vein:") ? "__vein:legacy:" + old : old;
  }

  function nextId(rawId: string): string {
    const count = seenCounts.get(rawId) ?? 0;
    seenCounts.set(rawId, count + 1);
    if (legacyIds) {
      // Only results saved before the upgrade get v0.4.2 ordering. New work
      // uses the current scheduler, even in a partially replayed function.
      const id = legacyKey(rawId, count);
      if (hasMemoized(id)) {
        if (legacyIds.has(id)) throw new NonRetriableError(`Ambiguous legacy step ID: ${id}`);
        legacyIds.add(id);
        return id;
      }
      return `__vein:step:${count}:${rawId}`;
    }
    // Escape the reserved namespace too, so no user ID aliases a generated key.
    if (count === 0 && !rawId.startsWith("__vein:")) return rawId;
    return `__vein:step:${count}:${rawId}`;
  }

  // Release all queued replay results together in registration order. This keeps
  // duplicate IDs stable regardless of WebCrypto completion order.
  let replayQueue = Promise.resolve();
  let decoding = false;
  // Promise.all exposes just one rejection. Track every exhausted error
  // released together, so a bulk replay can retry the failed siblings.
  let failedBatch: string[] = [];
  const decoders: Array<() => Promise<() => void>> = [];
  function replay<T>(decode: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      decoders.push(async () => {
        try {
          const value = await decode();
          return () => resolve(value);
        } catch (error) {
          // Protocol errors belong to the awaiting handler. Authentication and
          // malformed-envelope failures must abort even when the handler catches.
          if (managed && !safeInstanceOf(error, StepError) && !disposed) {
            disposed = true;
            rejectTurn(error);
          }
          return () => reject(error);
        }
      });
      if (decoding) return;
      decoding = true;
      replayQueue = replayQueue.then(async () => {
        const release: Array<() => void> = [];
        while (decoders.length && !disposed) {
          const batch = decoders.splice(0);
          release.push(...await Promise.all(batch.map(run => run())));
        }
        failedBatch = [];
        decoding = false;
        if (disposed) return;
        for (const complete of release) complete();
      });
    });
  }

  function hasMemoized(id: string): boolean {
    return Object.prototype.hasOwnProperty.call(ctx.memoizedSteps, id);
  }

  let codec: StepCodec | undefined;
  let remaining = 0;
  let pendingReplays = 0;
  function unwrapMemoized(id: string): any {
    remaining--;
    const entry = ctx.memoizedSteps[id];
    if (!validEnvelope(entry)) throw new NonRetriableError(`Invalid step envelope for ${id}`);
    if (Object.hasOwn(entry, "data")) return entry.data;
    // Keep storage namespaces out of the step IDs handlers use for recovery.
    const stepId = legacyIds ? id.replace(/^__vein:(?:legacy:|step:\d+:)/, "") : id;
    if (legacyIds?.has(id) && Object.hasOwn(entry.error, "__veinLegacyCause")) {
      const cause = entry.error.__veinLegacyCause;
      throw new StepError(cause?.message ?? "Step failed", stepId, cause);
    }
    const { __veinAttempt, ...cause } = entry.error;
    const failure = new StepError(stepId, cause);
    // Retain the legacy timeout diagnostic for step.invoke callers.
    if (failure.cause === undefined && cause.name === "TimeoutError") {
      failure.cause = cause;
      legacyDiagnostics.set(failure, cause);
    }
    if (Number.isInteger(__veinAttempt)) {
      const group = decoding ? failedBatch : [];
      group.push(id);
      replayedStepIds.set(failure, group);
    }
    // Inngest preserves the original name while retaining instanceof StepError.
    if (entry.error.name) failure.name = entry.error.name;
    throw failure;
  }

  // v0.4.2 returned saved results directly from async step methods. Adding a
  // promise turn here can swap occurrence numbers across parallel branches.
  function replayData(id: string) {
    if (legacyIds?.has(id) && !codec) return unwrapMemoized(id);
    const read = () => {
      const data = unwrapMemoized(id);
      return codec ? codec.decode(id, data) : data;
    };
    return replay(read);
  }

  function replaySleep(id: string) {
    const validate = () => {
      if (unwrapMemoized(id) !== null) throw new NonRetriableError("Invalid sleep result");
    };
    if (legacyIds?.has(id) && !codec) return validate();
    return resumeControl(() => replay(validate));
  }

  const neverResolve = <T>(): Promise<T> => new Promise<T>(() => {});

  function executeRun<T>(id: string, name: string, fn: () => unknown): Promise<T> {
    const execute = async () => {
      const result = await activeStep.run(ctx, () => withExecutingStep({ id, name }, () => Promise.resolve(fn())));
      return JSON.parse(JSON.stringify(result) ?? "null");
    };
    if (!managed) return execute();
    enqueue(async () => {
      try {
        const serialized = await execute();
        return { op: "StepRun", id, name, data: codec ? await codec.encode(id, serialized) : serialized };
      } catch (err) {
        return stepFailure(id, name, err);
      }
    });
    return neverResolve<T>();
  }

  const stepTools: StepTools = {
    async run<T>(
      idOrOptions: StepIdOrOptions,
      fn: (...args: any[]) => Promise<T> | T,
      ...input: any[]
    ): Promise<StepReturn<Awaited<T>>> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);

      if (hasMemoized(id)) {
        return replayData(id);
      }

      if (batchClosed || !matchesTarget(id)) return neverResolve<never>();
      plannedRuns.push({ id, name });
      const args = snapshot(() => copyInput(input));
      return executeRun<StepReturn<Awaited<T>>>(id, name, () => fn(...args()));
    },

    async sleep(idOrOptions: StepIdOrOptions, duration: TimeStr | number): Promise<void> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) return replaySleep(id);

      control({
        op: "Sleep",
        id,
        name,
        opts: { duration: durationToString(duration) },
      });
      return neverResolve<void>();
    },

    async sleepUntil(idOrOptions: StepIdOrOptions, time: Date | string | number): Promise<void> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (hasMemoized(id)) return replaySleep(id);

      const iso = deadlineString(time instanceof Date ? time : new Date(time));

      control({
        op: "Sleep",
        id,
        name,
        opts: { duration: iso },
      });
      return neverResolve<void>();
    },

    async waitForEvent<TEvent extends EventPayload = EventPayload>(
      idOrOptions: StepIdOrOptions,
      opts: WaitForEventOpts
    ): Promise<TEvent | null> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      const expectedEvent = opts?.event;
      requireNonBlank(expectedEvent, "Wait event name");
      if (hasMemoized(id)) {
        if (legacyIds?.has(id) && !codec) return unwrapMemoized(id);
        return resumeControl(() => replay(async () => {
          const event = unwrapMemoized(id);
          if (!codec || event === null) return event;
          if (event?.name !== expectedEvent) throw new NonRetriableError("Unexpected encrypted wait event type");
          return await codec.event(event) as TEvent;
        }));
      }

      const ifExpr =
        opts.if ??
        (opts.match != null ? `event.${opts.match} == async.${opts.match}` : undefined);

      control({
        op: "WaitForEvent",
        id,
        name,
        opts: {
          event: expectedEvent,
          timeout: durationToString(opts.timeout),
          // Older engines only read "if". Tell newer engines which grammar to use.
          ...(ifExpr != null ? { if: ifExpr, conditionKind: opts.if != null ? "if" : "match" } : {}),
        },
      });
      return neverResolve<TEvent | null>();
    },

    async sendEvent(
      idOrOptions: StepIdOrOptions,
      payload: EventPayload | EventPayload[]
    ): Promise<{ ids: string[] }> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const occ = seenCounts.get(rawId) ?? 0;
      const id = nextId(rawId);
      if (hasMemoized(id)) {
        return replayData(id);
      }

      if (batchClosed) return neverResolve<never>();
      const captured = snapshot(() => wireEvents(payload));
      const send = () => {
        const rawPayloads = captured();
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
        return ctx.sendEvents(payloads);
      };
      if (!managed) return send();
      enqueue(async () => {
        try {
          const res = await activeStep.run(ctx, send);
          return { op: "StepRun", id, name, data: codec ? await codec.encode(id, res) : res };
        } catch (err) {
          return stepFailure(id, name, err);
        }
      });
      return neverResolve<{ ids: string[] }>();
    },

    async invoke<TFn = any>(
      idOrOptions: StepIdOrOptions,
      opts: InvokeOpts<TFn>
    ): Promise<any> {
      if (disposed) return neverResolve<never>();
      const { id: rawId, name } = normalizeStepId(idOrOptions);
      const id = nextId(rawId);
      if (codec) throw new NonRetriableError("Encrypted step.invoke is unsupported");
      const targetFn = opts?.function as any;
      const resolveId = targetFn?.id;
      const fnId =
        typeof targetFn === "string"
          ? targetFn
          : typeof resolveId === "function"
            ? resolveId.call(targetFn, ctx.appId)
            : targetFn?.opts?.id;
      requireNonBlank(fnId, "Invoked function ID");
      if (hasMemoized(id)) {
        if (legacyIds?.has(id)) return unwrapMemoized(id);
        return resumeControl(() => replayData(id));
      }

      // Validate before deferring to a sibling control. Only serialize the
      // payload when this invocation is actually going to be dispatched.
      const timeoutValue = opts.timeout;
      if (timeoutValue !== undefined && typeof timeoutValue !== "string" && typeof timeoutValue !== "number") throw new NonRetriableError("Invocation timeout must be a duration");
      const timeout = timeoutValue === undefined ? undefined : durationToString(timeoutValue);
      if (managed && (batchClosed || pendingControl)) return neverResolve<never>();
      const { data = {}, user, v } = opts;
      control({
        op: "InvokeFunction",
        id,
        name,
        opts: {
          function_id: fnId,
          payload: JSON.parse(JSON.stringify({ data, user, v, returnFinishedEvent: true })),
          ...(timeout !== undefined ? { timeout } : {}),
        },
      });
      return neverResolve<any>();
    },

    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      // A nested durable step would wait for its own parent to flush.
      if (activeStep.getStore() === ctx) return globalThis.fetch(input, init);
      if (disposed) return neverResolve<Response>();
      // v0.4.2 fetched on every replay. Caching would resume parallel
      // requests in registration order and could reassign saved step IDs.
      if (legacyIds) return globalThis.fetch(input, init);
      const id = `__vein:fetch:${fetchCount++}`;
      const memoized = hasMemoized(id);
      if (!memoized && batchClosed) return neverResolve<Response>();
      const request = memoized ? undefined : snapshot(() => captureFetch(input, init));
      const saved = !request ? await replayData(id) : await executeRun(id, "fetch", async () => {
        const response = await globalThis.fetch(...request());
        const body = response.body === null ? null : Array.from(new Uint8Array(await response.arrayBuffer()));
        return { status: response.status, statusText: response.statusText,
          headers: Array.from(response.headers.entries()), body, url: response.url,
          redirected: response.redirected, type: response.type };
      });
      const response = new Response(saved.body === null ? null : new Uint8Array(saved.body), saved);
      return Object.defineProperties(response, {
        url: { value: saved.url }, redirected: { value: saved.redirected }, type: { value: saved.type },
      });
    },

    ai: {
      infer<T>(id: string, opts: { run: () => T | Promise<T> }) {
        const saved = legacyIds && hasMemoized(legacyKey(id, seenCounts.get(id) ?? 0));
        const result = stepTools.run(id, (bound: typeof opts) => bound.run(), opts);
        // v0.4.2 wrapped infer in an async method, adding a promise adoption turn.
        return saved ? (async () => result)() : result;
      },
      async wrap<T>(
        id: string,
        fn: (...args: any[]) => Promise<T> | T,
        ...args: any[]
      ): Promise<StepReturn<Awaited<T>>> {
        return stepTools.run(id, fn, ...args);
      },
    },
  };

  return {
    get replaying() { return (remaining > 0 || pendingReplays > 0) && activeStep.getStore() !== ctx; },
    failures,
    setSteps(steps) {
      if (!validStepMap(steps)) throw new NonRetriableError("Invalid step map");
      remaining = Object.keys(steps).length;
      ctx.memoizedSteps = steps;
    },
    setCodec(value) {
      // A codec may await transport I/O while the current batch is blocked
      // on that same codec. It cannot schedule another durable operation.
      codec = {
        encode: (id, data) => outsideHandler(() => Promise.resolve(value.encode(id, data))),
        decode: (id, data) => outsideHandler(() => Promise.resolve(value.decode(id, data))),
        event: event => outsideHandler(() => Promise.resolve(value.event(event))),
      };
    },
    step: stepTools,
    turnInterrupt,
    get started() { return started; },
    batchResult,
    dispose() {
      disposed = true;
    },
  };
}

export function createStepTools(ctx: StepRunnerContext): StepTools {
  return makeStepTurn(ctx, false).step;
}
