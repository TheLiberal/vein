import { durationMs } from "./duration.js";
export interface NonRetriableErrorOptions {
  cause?: unknown;
}

export class NonRetriableError extends Error {
  public readonly cause?: unknown;
  public readonly noRetry = true;

  constructor(message: string, options?: NonRetriableErrorOptions) {
    super(message);
    this.name = "NonRetriableError";
    this.cause = options?.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface RetryAfterErrorOptions {
  cause?: unknown;
}

export class RetryAfterError extends Error {
  public readonly retryAfter: string | number | Date;
  public readonly cause?: unknown;

  constructor(
    message: string,
    retryAfter: string | number | Date,
    options?: RetryAfterErrorOptions
  ) {
    super(message);
    this.name = "RetryAfterError";
    this.retryAfter = retryAfter;
    this.cause = options?.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class StepError extends Error {
  public readonly stepId?: string;
  public readonly cause?: unknown;

  constructor(message: string, stepId?: string, cause?: unknown) {
    super(message);
    this.name = "StepError";
    this.stepId = stepId;
    this.cause = cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface StepOpcode {
  op: "StepRun" | "Step" | "Sleep" | "WaitForEvent" | "InvokeFunction" | "StepError";
  id: string;
  name: string;
  data?: unknown;
  opts?: Record<string, unknown>;
  replayError?: boolean;
  error?: { name: string; message: string; stack?: string };
}

/**
 * Internal control-flow exception thrown when a step produces an opcode
 * that must be committed to the Vein Blood engine before continuing.
 */
export class StepInterrupt extends Error {
  public readonly opcodes: StepOpcode[];
  public readonly noRetry: boolean;

  constructor(opcodes: StepOpcode[], noRetry = false, private readonly delay?: string, private readonly deadline?: number) {
    super("__VEIN_STEP_INTERRUPT__");
    this.name = "StepInterrupt";
    this.opcodes = opcodes;
    this.noRetry = noRetry;
    Object.setPrototypeOf(this, StepInterrupt.prototype);
  }

  get retryAfter(): string | undefined {
    return this.noRetry ? undefined : retryHeader(this.delay, this.deadline);
  }
}

export const internalEvents = {
  FunctionFailed: "inngest/function.failed",
  FunctionCancelled: "inngest/function.cancelled",
  FunctionFinished: "inngest/function.finished",
  FunctionInvoked: "inngest/function.invoked",
  ScheduledTimer: "inngest/scheduled.timer",
} as const;

// Keep the storage ID private, including for repeated or escaped step names.
export const replayedStepIds = new WeakMap<object, string[]>();

export function describeError(value: unknown): { name: string; message: string; stack?: string; failedStepIds?: string[] } {
  try {
    const err = value as { message?: unknown; name?: unknown; stack?: unknown } | null;
    // Validate the same values we serialize, even for stateful getters.
    const rawName = err?.name;
    const rawMessage = err?.message;
    const stack = err?.stack;
    const name = typeof rawName === "string" && rawName ? rawName : "Error";
    const message = typeof rawMessage === "string" ? rawMessage : String(value);
    const failedStepIds = replayedStepIds.get(value as object);
    return { name, message: message || name, stack: typeof stack === "string" ? stack : undefined,
      ...(failedStepIds ? { failedStepIds } : {}) };
  } catch {
    return { name: "Error", message: "Unknown error" };
  }
}

export function isTerminalError(error: unknown): boolean {
  try {
    return error instanceof NonRetriableError || (error instanceof Error && "noRetry" in error && error.noRetry === true);
  } catch {
    return false;
  }
}

// A revoked Proxy can throw even during a prototype check.
export function safeInstanceOf<T>(value: unknown, type: new (...args: any[]) => T): value is T {
  try { return value instanceof type; } catch { return false; }
}

export function retryHeader(seconds?: string, deadlineMs?: number): string | undefined {
  if (deadlineMs === undefined) return seconds;
  return String(Math.max(Number(seconds ?? 0), 1, Math.ceil((deadlineMs - Date.now()) / 1000)));
}

// Keep absolute dates intact until the response is sent. Provider errors can
// have incompatible fields or throwing getters, even when their name matches.
export function readRetryAfter(error: unknown, name: string): { seconds?: string; deadlineMs?: number } {
  try {
    if (!(error instanceof RetryAfterError) && !(error instanceof Error && name === "RetryAfterError")) {
      return {};
    }
  } catch { return {}; }
  try {
    const value: unknown = (error as RetryAfterError).retryAfter;
    if (value instanceof Date) {
      const deadline = Date.prototype.getTime.call(value);
      return Number.isFinite(deadline) ? { deadlineMs: deadline } : { seconds: "60" };
    }
    let seconds: number;
    if (typeof value === "number") {
      seconds = value / 1000;
    } else if (typeof value === "string") {
      const text = value.trim();
      // Accept HTTP dates and ISO timestamps, without treating arbitrary
      // provider strings as dates through Date.parse's numeric heuristics.
      if (/^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]{0,6}[, ]|\d{4}-\d{2}-\d{2}T)/i.test(text)) {
        // HTTP's obsolete asctime form omits the zone but always uses GMT.
        const asctime = /^[a-z]{3} [a-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/i.test(text);
        const deadlineMs = Date.parse(asctime ? text + " GMT" : text);
        if (Number.isFinite(deadlineMs)) return { deadlineMs };
      }
      // Unitless retry headers are seconds, unlike numeric SDK inputs.
      seconds = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : (durationMs(text) ?? NaN) / 1000;
    } else return { seconds: "60" };
    return { seconds: Number.isSafeInteger(Math.ceil(seconds)) ? String(Math.max(1, Math.ceil(seconds))) : "60" };
  } catch { return { seconds: "60" }; }
}
