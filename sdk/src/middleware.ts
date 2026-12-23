import type { MiddlewareOptions } from "./types.js";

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
