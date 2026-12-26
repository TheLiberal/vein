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
  error?: { name: string; message: string; stack?: string };
}

/**
 * Internal control-flow exception thrown when a step produces an opcode
 * that must be committed to the Vein Blood engine before continuing.
 */
export class StepInterrupt extends Error {
  public readonly opcodes: StepOpcode[];
  public readonly noRetry: boolean;

  constructor(opcodes: StepOpcode[], noRetry = false, public readonly retryAfter?: string) {
    super("__VEIN_STEP_INTERRUPT__");
    this.name = "StepInterrupt";
    this.opcodes = opcodes;
    this.noRetry = noRetry;
    Object.setPrototypeOf(this, StepInterrupt.prototype);
  }
}

export const internalEvents = {
  FunctionFailed: "inngest/function.failed",
  FunctionCancelled: "inngest/function.cancelled",
  FunctionFinished: "inngest/function.finished",
  FunctionInvoked: "inngest/function.invoked",
  ScheduledTimer: "inngest/scheduled.timer",
} as const;

export function describeError(value: unknown): { name: string; message: string; stack?: string } {
  try {
    const err = value as { message?: unknown; name?: unknown; stack?: unknown } | null;
    const name = typeof err?.name === "string" && err.name ? err.name : "Error";
    const message = typeof err?.message === "string" ? err.message : String(value);
    return { name, message: message || name, stack: typeof err?.stack === "string" ? err.stack : undefined };
  } catch {
    return { name: "Error", message: "Unknown error" };
  }
}

export function isTerminalError(error: unknown): boolean {
  return error instanceof NonRetriableError || (error instanceof Error && "noRetry" in error && error.noRetry === true);
}

const secondsPerUnit: Record<string, number> = {
  ms: 0.001, s: 1, m: 60, h: 3600, d: 86400, w: 604800,
};

export function formatRetryAfterSeconds(retryAfter: string | number | Date): string {
  let seconds: number;
  if (retryAfter instanceof Date) {
    seconds = (retryAfter.getTime() - Date.now()) / 1000;
  } else if (typeof retryAfter === "number") {
    seconds = retryAfter / 1000;
  } else {
    // Unitless strings come from upstream HTTP Retry-After headers (seconds).
    const match = retryAfter.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)?$/);
    if (!match) return "60";
    seconds = Number(match[1]) * secondsPerUnit[match[2] ?? "s"];
  }
  return Number.isFinite(seconds) ? String(Math.max(1, Math.ceil(seconds))) : "60";
}
