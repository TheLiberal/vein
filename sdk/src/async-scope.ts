// Shared registry key so CJS/ESM modules and bundlers read the active
// AsyncLocalStorage without importing `node:async_hooks` into CJS shims.
export const ASYNC_STORAGE_KEY = Symbol.for("@vein-dev/sdk/experimental/v1");

interface AsyncScopeStore {
  getStore(): Record<string, any> | undefined;
  run<T>(store: Record<string, any>, callback: () => T): T;
}

function getStorage(): AsyncScopeStore | undefined {
  return (globalThis as typeof globalThis & { [ASYNC_STORAGE_KEY]?: AsyncScopeStore })[ASYNC_STORAGE_KEY];
}

/** @internal Read the active execution scope without importing node:async_hooks. */
export function _currentAsyncCtx() {
  return getStorage()?.getStore();
}

/** @internal Transports and logging must never allocate durable fetch IDs. */
export function outsideHandler<T>(fn: () => T): T {
  const storage = getStorage();
  const scope = storage?.getStore();
  if (!storage || !scope?.inHandler) return fn();
  return storage.run(Object.assign(Object.create(scope), { inHandler: false }), fn);
}
