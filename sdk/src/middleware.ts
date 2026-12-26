import type { MiddlewareInitArgs, MiddlewareOptions, MiddlewareRegisterReturn } from "./types.js";

export class InngestMiddleware<
  TOpts extends MiddlewareOptions = MiddlewareOptions,
> {
  public readonly name: TOpts["name"];
  public readonly init: TOpts["init"];

  constructor(opts: TOpts) {
    this.name = opts.name;
    this.init = opts.init;
  }
}

export namespace InngestMiddleware {
  export type Any = InngestMiddleware<any>;
  export type Stack = readonly InngestMiddleware.Any[];
}

const registrations = new WeakMap<object, Promise<MiddlewareRegisterReturn[]>>();

export function initializeMiddleware({ client, fn }: MiddlewareInitArgs) {
  const owner = fn ?? client;
  let cached = registrations.get(owner);
  if (!cached) {
    cached = Promise.resolve().then(async () => {
      const result: MiddlewareRegisterReturn[] = [];
      for (const mw of (fn ? fn.opts.middleware : client.middleware) ?? []) {
        result.push(await mw.init({ client, fn }));
      }
      return result;
    });
    registrations.set(owner, cached);
    cached.catch(() => registrations.delete(owner));
  }
  return cached;
}
