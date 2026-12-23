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

  constructor(opcodes: StepOpcode[], noRetry = false) {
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
