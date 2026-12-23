// Drop-in `inngest/experimental` compatibility module.
// Exposes `getAsyncCtx()` returning the active Vein execution context when called
// inside a running function, or `undefined` outside a function run.

let currentCtx: Record<string, any> | undefined = undefined;

export function _setCurrentAsyncCtx<T>(
  ctx: Record<string, any>,
  fn: () => Promise<T>
): Promise<T> {
  const prev = currentCtx;
  currentCtx = ctx;
  return fn().finally(() => {
    currentCtx = prev;
  });
}

export async function getAsyncCtx<
  TCtx extends Record<string, any> = Record<string, any>,
>(): Promise<TCtx | undefined> {
  return currentCtx as TCtx | undefined;
}
