// In-memory TestEngine for zero-server unit testing of multi-step Vein/Inngest functions.
// Designed for fast human & AI-agent TDD loops (<1ms per multi-step workflow).

import { StepInterrupt, type StepOpcode } from "./errors.js";
import type { InngestFunction } from "./function.js";
import { createStepTurn } from "./step.js";
import type { EventPayload, Logger } from "./types.js";

export interface TestEngineOptions<TFn extends InngestFunction<any, any> = InngestFunction<any, any>> {
  /** The Vein/Inngest function to execute. */
  function: TFn;
  /** Triggering event(s). Defaults to a synthetic empty event. */
  events?: EventPayload | EventPayload[];
  /** Pre-populated memoized step results or mocks keyed by step ID. */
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
    const rawEvents = this.opts.events
      ? Array.isArray(this.opts.events)
        ? this.opts.events
        : [this.opts.events]
      : [{ name: "test/event", data: {} }];
    const event = rawEvents[0]!;
    const runId = this.opts.runId ?? `test-run-${Math.random().toString(36).slice(2, 10)}`;
    const maxTurns = this.opts.maxTurns ?? 100;

    const memoized: Record<string, any> = { ...(this.opts.steps ?? {}) };
    const opcodes: StepOpcode[] = [];
    const sentEvents: EventPayload[] = [];
    const sleeps: Array<{ id: string; duration?: string }> = [];

    for (let turn = 1; turn <= maxTurns; turn++) {
      const controller = createStepTurn({
        memoizedSteps: memoized,
        appId: "test-app",
        sendEvents: async (payloads) => {
          sentEvents.push(...payloads);
          return { ids: payloads.map((_, i) => `evt_test_${sentEvents.length - payloads.length + i}`) };
        },
      });

      const ctx: any = {
        event,
        events: rawEvents,
        step: controller.step,
        runId,
        attempt: this.opts.attempt ?? 0,
        logger: this.opts.logger ?? silentLogger,
      };

      const handlerPromise = Promise.resolve()
        .then(() => (this.opts.function as any).fn(ctx))
        .then(
          (value) => ({ kind: "return" as const, value }),
          (error) => ({ kind: "throw" as const, error })
        );

      const outcome = await Promise.race([
        handlerPromise,
        controller.turnInterrupt.then((interrupt) => ({ kind: "interrupt" as const, interrupt })),
      ]);

      controller.dispose();

      if (outcome.kind === "return") {
        return { result: outcome.value, steps: memoized, opcodes, sentEvents, sleeps, turns: turn };
      }

      if (outcome.kind === "throw") {
        return {
          result: undefined,
          error: outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)),
          steps: memoized,
          opcodes,
          sentEvents,
          sleeps,
          turns: turn,
        };
      }

      for (const op of outcome.interrupt.opcodes) {
        opcodes.push(op);
        if (op.op === "StepRun") {
          memoized[op.id] = { data: op.data };
        } else if (op.op === "StepError") {
          memoized[op.id] = { error: op.error };
        } else if (op.op === "Sleep") {
          sleeps.push({ id: op.id, duration: op.opts?.duration ? String(op.opts.duration) : undefined });
          memoized[op.id] = { data: null };
        } else if (op.op === "WaitForEvent") {
          const evKey = op.opts?.event ? String(op.opts.event) : undefined;
          const mock =
            this.opts.waitForEventMocks?.[op.id] ??
            (evKey ? this.opts.waitForEventMocks?.[evKey] : undefined) ??
            null;
          memoized[op.id] = mock;
        } else if (op.op === "InvokeFunction") {
          const mock = this.opts.invokeMocks?.[op.id] ?? null;
          memoized[op.id] = mock;
        }
      }
    }

    throw new Error(`TestEngine exceeded maxTurns (${maxTurns}) — check for non-deterministic step IDs.`);
  }
}
