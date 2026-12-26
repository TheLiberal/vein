import { serve as edge } from "./edge.js";
import type { ServeHandlerOptions } from "./serve.js";

export const frameworkName = "sveltekit";
export function serve(opts: ServeHandlerOptions) {
  const fetch = edge(opts);
  const handle = ({ request }: { request: Request }) => fetch(request);
  return Object.assign(handle, { GET: handle, POST: handle, PUT: handle });
}
