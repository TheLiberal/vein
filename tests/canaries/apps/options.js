export function options(Inngest) {
  const client = new Inngest({
    id: "canary",
    isDev: false,
    baseUrl: process.env.ENGINE,
  });
  const job = client.createFunction(
    { id: "pipeline", retries: 1 },
    { event: "canary/start" },
    async ({ step, event, attempt }) => {
      const value = await step.run("first", () => event.data.value + " ✓");
      await step.sleep("pause", "300ms");
      const result = await step.run("second", () => value + "!");
      if (attempt === 0) throw new Error("planned canary retry");
      return { result, attempt };
    },
  );
  return { client, functions: [job], streaming: "force" };
}
