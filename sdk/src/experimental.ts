import { AsyncLocalStorage } from "node:async_hooks";

// Both module loaders must observe the same async scope.
const storageKey = Symbol.for("@vein-dev/sdk/experimental/v1");
const registry = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<Record<string, any>> };
const storage = registry[storageKey] ??= new AsyncLocalStorage<Record<string, any>>();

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

/** @internal Transports and logging must never allocate durable fetch IDs. */
export function outsideHandler<T>(fn: () => T): T {
  const scope = storage.getStore();
  if (!scope?.inHandler) return fn();
  return storage.run(Object.assign(Object.create(scope), { inHandler: false }), fn);
}

/** @internal Read the scope before callers can mutate fetch arguments. */
export function _currentAsyncCtx() {
  return storage.getStore();
}

export async function getAsyncCtx<TCtx extends Record<string, any> = Record<string, any>>() {
  return _currentAsyncCtx() as TCtx | undefined;
}
