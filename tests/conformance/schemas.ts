import { Inngest, EventSchemas } from "inngest";

type Events = { "check/typed": { data: { n: number } } };
const client = new Inngest({
  id: "types",
  schemas: new EventSchemas().fromRecord<Events>(),
});
client.createFunction(
  { id: "typed" },
  { event: "check/typed" },
  async ({ event }) => {
    // @ts-expect-error The schema must reject string assignment, including accidental any.
    const wrong: string = event.data.n;
    return event.data.n.toFixed();
  },
);
