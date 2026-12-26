import { serve as edge } from "./edge.js";
import type { ServeHandlerOptions } from "./serve.js";

export const frameworkName = "cloudflare";
export type PagesHandlerArgs = [{ request: Request; env?: unknown }];
export type WorkersHandlerArgs = [Request, unknown?, unknown?];

export function serve(opts: ServeHandlerOptions) {
  return (...[input, env]: PagesHandlerArgs | WorkersHandlerArgs) => {
    const bindings = ("request" in input ? input.env : env) as Record<string, string> | undefined;
    return edge({
      ...opts,
      signingKey: opts.signingKey ?? bindings?.VEIN_SIGNING_KEY ?? bindings?.INNGEST_SIGNING_KEY,
      signingKeyFallback: opts.signingKeyFallback || bindings?.VEIN_SIGNING_KEY_FALLBACK || bindings?.INNGEST_SIGNING_KEY_FALLBACK,
    })(
      "request" in input ? input.request : input
    );
  };
}
