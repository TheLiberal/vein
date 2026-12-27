import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function testFunction(
  target: string,
  raw?: string,
  file?: string,
) {
  if (!raw) throw Error("Expected --event JSON");
  const event = JSON.parse(raw);
  if (!event || typeof event !== "object" || Array.isArray(event))
    throw Error("Expected an event object");
  const byId = !!file || !existsSync(target);
  const path = resolve(byId ? (file ?? "vein.functions.ts") : target);
  if (!existsSync(path)) throw Error("Missing function module " + path);
  const { TestEngine } = createRequire(path)("@vein-dev/sdk");
  const exports = await import(pathToFileURL(path).href);
  const functions = [...new Set(Object.values<any>(exports).flat())].filter(
    (fn) =>
      typeof fn?.fn === "function" &&
      typeof fn.id === "function" &&
      fn.client &&
      (!byId || fn.id() === target || fn.id(fn.client.id) === target),
  );
  if (functions.length !== 1)
    throw Error(
      "Expected one matching function. Use vein test ID --file FILE --event JSON",
    );
  const fn = functions[0];
  const trace = await new TestEngine({
    function: fn,
    events: event.name
      ? event
      : {
          name: fn.triggers.find((t: any) => t.event)?.event ?? "test/event",
          data: event,
        },
  }).execute();
  return {
    functionId: fn.id(),
    ...trace,
    error: trace.error && {
      name: trace.error.name,
      message: trace.error.message,
    },
  };
}
