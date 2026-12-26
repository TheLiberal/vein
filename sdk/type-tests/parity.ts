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

type UserId = string & { readonly __brand: "user" };
type Amount = number & { readonly __brand: "amount" };
type User = { id: UserId; amount: Amount; metadata: unknown; tag?: unknown };
declare const user: User;
client.createFunction({ id: "branded" }, { event: "created" }, async ({ step }) => {
  const saved: User = await step.run("user", () => user);
  const id: string = saved.id;
  const amount: number = saved.amount;
  return { id, amount };
});

client.createFunction({
  id: "compensate",
  onFailure: ({ events }) => {
    const id: string = events[0].data.event.data.id;
    // @ts-expect-error failure notifications nest the original payload
    events[0].data.id;
    return id;
  },
}, { event: "created" }, () => 1);

client.createFunction({ id: "inference" }, { event: "created" }, async ({ step }) => {
  const model = new Proxy({ gen: async () => ({ date: new Date() }) }, {});
  const output = await step.ai.infer("generate", {
    model,
    run() {
      // @ts-expect-error the receiver must retain the model's actual methods
      this.model.missing();
      return this.model.gen();
    },
  });
  const date: string = output.date;
  // @ts-expect-error inferred output is JSON, not any
  output.date.getTime();
  const plain: number = await step.ai.infer<number>("plain", { run: () => 1 });
  return { date, plain };
});

const lifecycle = new Inngest({
  id: "lifecycle",
  schemas: new EventSchemas().fromUnion<
    { name: "opened" | "closed"; data: { ticketId: string } } |
    { name: "updated"; data: { count: number } }
  >(),
});
lifecycle.createFunction({ id: "opened" }, { event: "opened" }, ({ event }) => {
  const name: "opened" = event.name;
  const id: string = event.data.ticketId;
  // @ts-expect-error unrelated union member
  event.data.count;
  return { name, id };
});
