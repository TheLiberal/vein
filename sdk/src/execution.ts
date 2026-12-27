import { deserializeError, internalEvents, safeInstanceOf, StepInterrupt } from "./errors.js";
import { _currentAsyncCtx, _setCurrentAsyncCtx } from "./experimental.js";
import { replayLogger, initializeMiddleware } from "./middleware.js";
import type { InngestFunction } from "./function.js";
import type { StepTurnController } from "./step.js";
import type { EventPayload, FunctionRunHookArgs, MiddlewareRunHooks } from "./types.js";

export function validEventBatch(events: unknown): events is EventPayload[] {
  if (!Array.isArray(events)) return false;
  for (const item of events) {
    if (typeof item?.name !== "string") return false;
  }
  return true;
}

type Result = { data?: any; error?: any };

export async function executeTurn(
  fn: InngestFunction.Any,
  ctx: FunctionRunHookArgs["ctx"],
  steps: Record<string, any>,
  controller: StepTurnController,
  reqArgs: readonly any[] = [],
  appId = fn.client.id,
  failureAlias = false,
  capture?: (level: string, args: unknown[]) => void
): Promise<{ interrupt?: StepInterrupt; result: { json?: string; error?: unknown } }> {
  const client = fn.client;
  let handler = fn.fn;
  const event = ctx.event;
  if (typeof fn.opts.onFailure === "function" && (failureAlias ||
      (event?.name === internalEvents.FunctionFailed && [fn.id(), fn.id(appId)].includes(event.data?.function_id)))) {
    handler = fn.opts.onFailure;
    const failure = event.data?.error;
    ctx.error = deserializeError({ ...failure, message: failure?.message ?? "Function failed" });
    if (validEventBatch(event.data?.events) && event.data.events.length) ctx.events = event.data.events;
    else if (typeof event.data?.event?.name === "string") ctx.events = [event.data.event];
  }
  // Keep direct reads of middleware fields live without adding cycles to ctx.
  const scope = Object.assign(Object.create(ctx), { app: client, execution: { ctx } });
  // Only handler code can schedule durable I/O. Middleware may await its own
  // transport before the turn starts or after the controller has closed.
  const handlerScope = Object.assign(Object.create(scope), { inHandler: true });
  return _setCurrentAsyncCtx(scope, async () => {
    const hooks: MiddlewareRunHooks[] = [];
    // Cleanup is observational. A failed hook or logger must never replace
    // settled opcodes, which may represent writes that already happened.
    async function cleanup(phase: string, run: () => unknown) {
      try {
        await run();
      } catch (error) {
        try {
          await ctx.logger.error(`Middleware ${phase} failed`, error);
        } catch { /* Preserve the original outcome even if reporting fails. */ }
      }
    }
    let interrupt: StepInterrupt | undefined;
    let result: Result = {};
    try {
      const registrations = [
        ...await initializeMiddleware({ client }),
        ...await initializeMiddleware({ client, fn }),
      ];
      for (const reg of registrations) {
        if (reg.onFunctionRun) hooks.push(await reg.onFunctionRun({ ctx, fn, steps, reqArgs }));
      }
      for (const hook of hooks) {
        const input = await hook.transformInput?.({ ctx, fn, steps, reqArgs });
        if (input?.ctx) Object.assign(ctx, input.ctx);
        if (input?.steps) steps = input.steps;
        if (hook.stepCodec) controller.setCodec(hook.stepCodec);
      }
      for (const hook of hooks) await hook.beforeMemoization?.();
      controller.setSteps(steps);
      const outputHooks = [...hooks].reverse();
      for (const hook of outputHooks) await hook.afterMemoization?.();
      ctx.logger = replayLogger(ctx.logger, () => Boolean(_currentAsyncCtx()?.inHandler && controller.replaying), capture);
      for (const hook of hooks) await hook.beforeExecution?.();
      try {
        const outcome = await Promise.race([
          _setCurrentAsyncCtx(handlerScope, () => Promise.resolve().then(() => handler(ctx)).then(data => ({ data }))),
          controller.turnInterrupt,
        ]);
        if (outcome instanceof StepInterrupt) interrupt = outcome;
        else result = outcome;
      } catch (error) {
        if (safeInstanceOf(error, StepInterrupt)) interrupt = error;
        else result = { error: error ?? new Error("Handler failed without an error") };
      }
      // Close the turn before async cleanup can let abandoned sibling writes start.
      controller.dispose();
      // An early return (including a caught parallel rejection) cannot
      // complete the run until started steps have been committed and replayed.
      const started = await controller.started;
      for (const hook of outputHooks) await cleanup("afterExecution", () => hook.afterExecution?.());
      const failures = controller.failures;
      for (const { id, name } of started ?? []) {
        if (!failures.has(id)) continue;
        for (const hook of outputHooks) {
          await cleanup("transformOutput", async () => {
            const output = await hook.transformOutput?.({ result: { error: failures.get(id) }, step: { id, name } });
            if (output?.result?.error != null) failures.set(id, output.result.error);
          });
        }
      }
      if (started && result.error === undefined) interrupt = controller.batchResult(started);
      let json: string | undefined;
      if (!interrupt) {
        for (const hook of outputHooks) {
          try {
            const output = await hook.transformOutput?.({ result });
            if (output?.result) result = { ...result, ...output.result };
          } catch (error) {
            result = { error: error ?? new Error("Output transformation failed") };
          }
        }
        // A serializer can fail after transformation. Notify completion hooks
        // only once the wire outcome is known.
        if (result.error === undefined) {
          try { json = JSON.stringify(result.data) ?? "null"; }
          catch (error) { result = { error: error ?? new Error("Result serialization failed") }; }
        }
        // Encode handler failures only after redaction and retry transforms.
        if (started) interrupt = controller.batchResult(started, result.error);
      }
      // Completion can release shared resources. Wait for every sibling and
      // report the first failure in commit order, once per turn.
      const failed = interrupt?.opcodes.find(op => op.op === "StepError" && !op.replayError)
        ?? interrupt?.opcodes.find(op => op.op === "StepError");
      if (failed && result.error === undefined) result = { error: failures.get(failed.id) ?? failed.error };
      if (!interrupt || result.error !== undefined) {
        for (const hook of outputHooks) await cleanup("finished", () => hook.finished?.({ result: { ...result } }));
      }
      for (const hook of outputHooks) await cleanup("beforeResponse", () => hook.beforeResponse?.());
      return { interrupt, result: { json, error: result.error } };
    } catch (error) {
      return { result: { error: error ?? new Error("Turn failed without an error") } };
    } finally {
      controller.dispose();
    }
  });
}
