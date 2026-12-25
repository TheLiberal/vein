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

export function formatRetryAfterSeconds(retryAfter: string | number | Date): string {
  if (retryAfter instanceof Date) {
    return String(Math.max(1, Math.ceil((retryAfter.getTime() - Date.now()) / 1000)));
  }
  if (typeof retryAfter === "number") {
    return String(Math.max(1, Math.ceil(retryAfter)));
  }
  const m = String(retryAfter).trim().match(/^(\d+)(ms|s|m|h|d)?$/);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] ?? "s";
    if (unit === "ms") return String(Math.max(1, Math.ceil(n / 1000)));
    if (unit === "s") return String(n);
    if (unit === "m") return String(n * 60);
    if (unit === "h") return String(n * 3600);
    if (unit === "d") return String(n * 86400);
  }
  return "60";
}
