import { Inngest, EventSchemas, type Handler, type GetStepTools, type StepReturn } from "../src/index.js";

const client = new Inngest({
  id: "types",
  schemas: new EventSchemas().fromRecord<{
    created: { data: { id: string } };
    updated: { data: { count: number } };
  }>(),
});
client.createFunction({ id: "typed" }, { event: "created" }, async ({ event, step }) => {
  const id: string = event.data.id;
  // @ts-expect-error data must not be any
  event.data.count;
  const tools: GetStepTools<typeof client, "created"> = step;
  const nothing: null = await tools.run("void", () => {});
  const tuple: [string, null, { when: string }[]] = await step.run("nested",
    () => [new Date(), undefined, [{ when: new Date() }]] as const);
  return { id, nothing, tuple };
});
const handler: Handler<typeof client, "updated", { trace: boolean }> = ({ event, trace }) => {
  // @ts-expect-error wrong event
  event.data.id;
  return trace && event.data.count;
};
declare const value: StepReturn<{ missing: undefined; when: Date | undefined }>;
// @ts-expect-error omitted from JSON
value.missing;
const optional: string | undefined = value.when;

import { encryptionMiddleware } from "../src/index.js";
declare const dynamic: StepReturn<{ data: any; fields: Record<string, any> }>;
dynamic.data.value;
dynamic.fields.someKey;
const encrypted = new Inngest({
  id: "encrypted",
  schemas: new EventSchemas().fromRecord<{ created: { data: { id: string } } }>(),
  middleware: [encryptionMiddleware({ key: new Uint8Array(32) })],
});
encrypted.createFunction({ id: "typed" }, { event: "created" }, ({ event }) => {
  // @ts-expect-error encryption preserves the event schema
  event.data.nonexistent;
  return event.data.id;
});

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
declare const json: JsonValue;
const recursive: StepReturn<JsonValue> = json;
client.createFunction({ id: "recursive" }, { event: "created" }, ({ step }) =>
  step.run("json", (): JsonValue => json));
