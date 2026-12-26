import { internalEvents, safeInstanceOf, StepInterrupt } from "./errors.js";
import { _setCurrentAsyncCtx } from "./experimental.js";
import { initializeMiddleware } from "./middleware.js";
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
  appId = fn.client.id
): Promise<{ interrupt?: StepInterrupt; result: { json?: string; error?: unknown } }> {
  const client = fn.client;
  let handler = fn.fn;
  const event = ctx.event;
  if (event?.name === internalEvents.FunctionFailed && typeof fn.opts.onFailure === "function" &&
      event.data?.function_id === fn.id(appId)) {
    handler = fn.opts.onFailure;
    const failure = event.data.error;
    ctx.error = Object.assign(new Error(failure?.message ?? "Function failed"), {
      name: failure?.name ?? "Error", stack: failure?.stack,
    });
  }
  // Keep direct reads of middleware fields live without adding cycles to ctx.
  const scope = Object.assign(Object.create(ctx), { app: client, execution: { ctx } });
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
      for (const hook of [...hooks].reverse()) await hook.afterMemoization?.();
      for (const hook of hooks) await hook.beforeExecution?.();
      try {
        const outcome = await Promise.race([
          Promise.resolve().then(() => handler(ctx)).then(data => ({ data })),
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
      const started = !interrupt && controller.started ? await controller.started : undefined;
      if (started && result.error === undefined) interrupt = controller.batchResult(started);
      hooks.reverse();
      for (const hook of hooks) await cleanup("afterExecution", () => hook.afterExecution?.());
      let json: string | undefined;
      if (!interrupt) {
        for (const hook of hooks) {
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
        if (!interrupt || result.error !== undefined) {
          for (const hook of hooks) await cleanup("finished", () => hook.finished?.({ result: { ...result } }));
        }
      }
      for (const hook of hooks) await cleanup("beforeResponse", () => hook.beforeResponse?.());
      return { interrupt, result: { json, error: result.error } };
    } catch (error) {
      return { result: { error: error ?? new Error("Turn failed without an error") } };
    } finally {
      controller.dispose();
    }
  });
}
