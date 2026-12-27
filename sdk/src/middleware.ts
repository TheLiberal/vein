import { outsideHandler } from "./async-scope.js";
import type { Logger, MiddlewareInitArgs, MiddlewareOptions, MiddlewareRegisterReturn } from "./types.js";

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
      const stack = (fn ? fn.opts.middleware : client.rawMiddleware) ?? [];
      for (const mw of stack) {
        result.push(await mw.init({ client, fn }));
      }
      return result;
    });
    registrations.set(owner, cached);
    cached.catch(() => registrations.delete(owner));
  }
  return cached;
}

// Wrap the final middleware-provided logger, including child loggers. Keep
// custom methods bound to their original receiver (e.g. private class fields).
export function replayLogger(logger: Logger, replaying: () => boolean, capture?: (level: string, args: unknown[]) => void): Logger {
  const target = typeof logger === "function" ? (() => {}) : Object.create(logger);
  return new Proxy(target, {
    apply(_, receiver, args) {
      if (!replaying()) return outsideHandler(() => Reflect.apply(logger as any, receiver, args));
    },
    get(_, key) {
      const value = outsideHandler(() => Reflect.get(logger, key, logger));
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        if (replaying() && ["info", "warn", "debug", "error", "trace", "fatal", "log"].includes(String(key))) return;
        capture?.(String(key), args);
        const result = outsideHandler(() => value.apply(logger, args));
        return key === "child" ? replayLogger(result, replaying, capture) : result;
      };
    },
  });
}
