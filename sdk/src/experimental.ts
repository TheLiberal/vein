import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage<Record<string, any>>();

export function _setCurrentAsyncCtx<T>(ctx: Record<string, any>, fn: () => Promise<T>) {
  return storage.run(ctx, fn);
}

export async function getAsyncCtx<TCtx extends Record<string, any> = Record<string, any>>() {
  return storage.getStore() as TCtx | undefined;
}
