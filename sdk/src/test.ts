// In-memory TestEngine for zero-server unit testing of multi-step Vein/Inngest functions.
// Designed for fast human & AI-agent TDD loops (<1ms per multi-step workflow).

import { executeTurn, validEventBatch } from "./execution.js";
import { internalEvents, safeInstanceOf, describeError, NonRetriableError, isTerminalError, StepError, type StepOpcode } from "./errors.js";
import type { InngestFunction } from "./function.js";
import { isRecord } from "./inputs.js";
import { createStepTurn, handlerFailureId, validStepMap } from "./step.js";
import type { EventPayload, Logger } from "./types.js";

export interface TestEngineOptions<TFn extends InngestFunction<any, any> = InngestFunction<any, any>> {
  /** The Vein/Inngest function to execute. */
  function: TFn;
  /** Triggering event(s). Defaults to a synthetic empty event. */
  events?: EventPayload | EventPayload[];
  /** Wire envelopes ({ data } or { error }) keyed by step ID. */
  steps?: Record<string, any>;
  /** Mock results for `step.waitForEvent` keyed by step ID (or event name). */
  waitForEventMocks?: Record<string, EventPayload | null>;
  /** Mock results for `step.invoke` keyed by step ID. */
  invokeMocks?: Record<string, any>;
  /** Custom run ID (defaults to `test-run-<random>`). */
  runId?: string;
  /** Current attempt number (default 0). */
  attempt?: number;
  /** Max replay turns before aborting infinite loops (default 100). */
  maxTurns?: number;
  /** Optional custom logger. */
  logger?: Logger;
}

export interface TestEngineResult<TResult = any> {
  /** Final return value of the function handler, if it completed. */
  result: TResult;
  /** Error thrown by the function, if it failed. */
  error?: Error;
  /** Final memoized step state map (stepId -> value). */
  steps: Record<string, any>;
  /** All step opcodes recorded across replay turns. */
  opcodes: StepOpcode[];
  /** All events emitted via `step.sendEvent`. */
  sentEvents: EventPayload[];
  /** All `step.sleep` / `step.sleepUntil` durations encountered (auto-fast-forwarded). */
  sleeps: Array<{ id: string; duration?: string }>;
  /** Total replay turns executed. */
  turns: number;
}

function wireResult(value: unknown) {
  return JSON.parse(JSON.stringify(value) ?? "null");
}

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/**
 * Pure in-memory durable execution test harness.
 * Automatically replays `step.run`, parallel `Promise.all`, fast-forwards `step.sleep`,
 * captures `step.sendEvent`, and resolves mocked `step.waitForEvent` / `step.invoke` in <1ms.
 */
export class TestEngine<TFn extends InngestFunction<any, any> = InngestFunction<any, any>> {
  private readonly opts: TestEngineOptions<TFn>;

  constructor(opts: TestEngineOptions<TFn>) {
    this.opts = opts;
  }

  public async execute(): Promise<TestEngineResult> {
    const rawEvents = this.opts.events !== undefined
      ? Array.isArray(this.opts.events)
        ? this.opts.events
        : [this.opts.events]
      : [{ name: "test/event", data: {} }];
    const invalid = (message: string): TestEngineResult => ({
      result: undefined, error: new NonRetriableError(message),
      steps: {}, opcodes: [], sentEvents: [], sleeps: [], turns: 0,
    });
    if (!validEventBatch(rawEvents) || !rawEvents.length) return invalid("Invalid event batch");
    const fixtures = this.opts.steps === undefined ? {} : this.opts.steps;
    if (!validStepMap(fixtures)) return invalid("Invalid step map");

    // Validate the wire representation too. JSON can omit fields or replace
    // values through toJSON before the first middleware hook sees them.
    const waits = this.opts.waitForEventMocks === undefined ? {} : this.opts.waitForEventMocks;
    const invokes = this.opts.invokeMocks === undefined ? {} : this.opts.invokeMocks;
    if (!isRecord(waits) || !isRecord(invokes)) return invalid("Invalid mock map");
    let waitMocks: Record<string, EventPayload | null>;
    let invokeMocks: Record<string, unknown>;
    let inputs: string;
    let snapshot: { event: EventPayload; events: EventPayload[]; steps: Record<string, any> };
    try {
      waitMocks = JSON.parse(JSON.stringify(waits));
      // A child without a return value completes with JSON null.
      invokeMocks = Object.fromEntries(Object.entries(invokes).map(([id, value]) => [id, wireResult(value)]));
      inputs = JSON.stringify({ event: rawEvents[0], events: rawEvents });
      snapshot = { ...JSON.parse(inputs), steps: JSON.parse(JSON.stringify(fixtures)) };
    } catch {
      return invalid("Fixtures must be JSON serializable");
    }
    if (!isRecord(waitMocks) || !isRecord(invokeMocks) ||
        Object.keys(waits).some(key => !Object.hasOwn(waitMocks, key)) ||
        Object.keys(invokes).some(key => !Object.hasOwn(invokeMocks, key)) ||
        Object.values(waitMocks).some(event => event !== null && typeof event?.name !== "string")) {
      return invalid("Invalid mock map");
    }
    if (typeof snapshot.event?.name !== "string" || !validEventBatch(snapshot.events) ||
        !snapshot.events.length) return invalid("Invalid event batch");
    if (!validStepMap(snapshot.steps)) return invalid("Invalid step map");
    const runId = this.opts.runId ?? `test-run-${Math.random().toString(36).slice(2, 10)}`;
    const maxTurns = this.opts.maxTurns ?? 100;

    let attempt = this.opts.attempt ?? 0;
    // The engine gives failure notifications their own two-attempt budget.
    const maxAttempts = snapshot.event.name === internalEvents.FunctionFailed
      ? 2 : (this.opts.function.opts.retries ?? 3) + 1;
    const memoized = Object.assign(Object.create(null), snapshot.steps);
    const client = this.opts.function.client;
    const opcodes: StepOpcode[] = [];
    const sentEvents: EventPayload[] = [];
    const sleeps: Array<{ id: string; duration?: string }> = [];

    for (let turn = 1; turn <= maxTurns; turn++) {
      // Each HTTP delivery parses a fresh copy, including separate event and batch objects.
      const { event, events } = JSON.parse(inputs);
      const steps = JSON.parse(JSON.stringify(memoized));
      const controller = createStepTurn({
        memoizedSteps: steps,
        finalAttempt: attempt + 1 >= maxAttempts,
        appId: client.id,
        runId,
        replayCount: 0,
        sendEvents: payloads => client.sendWithTransport(payloads, (async (_, init) => {
          const events: EventPayload[] = JSON.parse(String(init?.body));
          const ids = events.map((e, i) => e.id ?? `evt_test_${sentEvents.length + i}`);
          sentEvents.push(...events);
          return Response.json({ ids });
        }) as typeof fetch, this.opts.function),
      });

      const ctx: any = {
        event,
        events,
        step: controller.step,
        runId,
        attempt, maxAttempts,
        logger: this.opts.logger ?? silentLogger,
      };

      const { interrupt, result } = await executeTurn(this.opts.function, ctx, steps, controller);
      if (!interrupt) {
        const error = result.error;
        if (error !== undefined && !isTerminalError(error) && !safeInstanceOf(error, StepError) && ++attempt < maxAttempts) continue;
        return {
          result: result.json === undefined ? undefined : JSON.parse(result.json),
          error: error === undefined || safeInstanceOf(error, Error) ? error : Object.assign(new Error(), describeError(error)),
          steps: memoized, opcodes, sentEvents, sleeps, turns: turn,
        };
      }

      opcodes.push(...interrupt.opcodes);
      const failure = interrupt.opcodes.find(op => op.op === "StepError" && !op.replayError);
      for (const op of interrupt.opcodes) {
        if (op.replayError) memoized[op.id] = { error: op.error };
        if (op.op === "StepRun" || op.op === "Step") memoized[op.id] = { data: op.data };
      }
      if (failure) {
        if (!interrupt.noRetry && ++attempt < maxAttempts) continue;
        return {
          result: undefined,
          error: failure.id === handlerFailureId
            ? (safeInstanceOf(result.error, Error) ? result.error : Object.assign(new Error(), failure.error))
            : new StepError(failure.error?.message ?? "Step failed", failure.id, failure.error),
          steps: memoized, opcodes, sentEvents, sleeps, turns: turn,
        };
      }

      if (interrupt.opcodes.some(op => op.replayError || op.op === "StepRun")) attempt = 0;

      // Like the engine, commit at most one control operation after sibling successes.
      for (const op of interrupt.opcodes) {
        if (op.op === "Sleep") {
          sleeps.push({ id: op.id, duration: op.opts?.duration ? String(op.opts.duration) : undefined });
          memoized[op.id] = { data: null };
        } else if (op.op === "WaitForEvent") {
          const evKey = op.opts?.event ? String(op.opts.event) : undefined;
          const mock = Object.hasOwn(waitMocks, op.id) ? waitMocks[op.id]
            : evKey && Object.hasOwn(waitMocks, evKey) ? waitMocks[evKey] : null;
          memoized[op.id] = { data: mock };
        } else if (op.op === "InvokeFunction") {
          const mock = Object.hasOwn(invokeMocks, op.id) ? invokeMocks[op.id] : null;
          memoized[op.id] = { data: mock };
        } else continue;
        break;
      }
    }

    throw new Error(`TestEngine exceeded maxTurns (${maxTurns}) — check for non-deterministic step IDs.`);
  }
}
