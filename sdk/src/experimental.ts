import { AsyncLocalStorage } from "node:async_hooks";
import { ASYNC_STORAGE_KEY, _currentAsyncCtx, outsideHandler } from "./async-scope.js";

// Both module loaders must observe the same async scope.
const registry = globalThis as typeof globalThis & { [ASYNC_STORAGE_KEY]?: AsyncLocalStorage<Record<string, any>> };
const storage = registry[ASYNC_STORAGE_KEY] ??= new AsyncLocalStorage<Record<string, any>>();

export { _currentAsyncCtx, outsideHandler };

export function _setCurrentAsyncCtx<T>(ctx: Record<string, any>, fn: () => Promise<T>) {
  return storage.run(ctx, fn);
}

export function withExecutingStep<T>(executingStep: { id: string; name: string }, fn: () => T): T {
  const parent = storage.getStore();
  if (!parent) return fn();
  const scope = Object.assign(Object.create(parent), {
    executingStep, execution: { ...parent.execution, executingStep },
  });
  return storage.run(scope, fn);
}

export async function getAsyncCtx<TCtx extends Record<string, any> = Record<string, any>>() {
  return _currentAsyncCtx() as TCtx | undefined;
}
