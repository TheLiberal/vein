import { AsyncLocalStorage } from "node:async_hooks";

// Both module loaders must observe the same async scope.
const storageKey = Symbol.for("@vein-dev/sdk/experimental/v1");
const registry = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<Record<string, any>> };
const storage = registry[storageKey] ??= new AsyncLocalStorage<Record<string, any>>();

export function _setCurrentAsyncCtx<T>(ctx: Record<string, any>, fn: () => Promise<T>) {
  return storage.run(ctx, fn);
}

export async function getAsyncCtx<TCtx extends Record<string, any> = Record<string, any>>() {
  return storage.getStore() as TCtx | undefined;
}
