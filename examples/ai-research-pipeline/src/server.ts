import { Inngest, serve } from "@vein-dev/sdk";

const VEIN_URL = process.env.VEIN_BASE_URL ?? "http://127.0.0.1:8288";
const PORT = Number(process.env.PORT ?? 4101);

export const vein = new Inngest({
  id: "ai-research-pipeline",
  baseUrl: VEIN_URL,
  isDev: true,
});

// Child worker: summarizes a single research angle durably (never re-bills LLM tokens on retry!)
export const summarizeAngle = vein.createFunction(
  {
    id: "summarize-angle",
    name: "Summarize Research Angle",
    retries: 3,
    concurrency: [{ limit: 5, key: "event.data.topic" }],
  },
  { event: "research/angle.requested" },
  async ({ event, step }) => {
    const sources = await step.run("fetch-sources", async () => {
      return [
        { title: `${event.data.angle} — Benchmark Study`, confidence: 0.94 },
        { title: `${event.data.angle} — Production Architecture Notes`, confidence: 0.89 },
      ];
    });

    const summary = await step.run("llm-synthesize", async () => {
      return {
        angle: event.data.angle,
        keyFinding: `Analyzed ${sources.length} primary sources for "${event.data.angle}" on ${event.data.topic}.`,
        citations: sources.length,
      };
    });

    return summary;
  }
);

// Orchestrator: decomposes a query -> invokes durable sub-agents -> compiles executive brief
export const deepResearch = vein.createFunction(
  {
    id: "deep-research",
    name: "Deep Multi-Agent Research",
    retries: 2,
    idempotency: "event.data.requestId",
  },
  { event: "research/requested" },
  async ({ event, step }) => {
    const angles = await step.run("plan-angles", async () => [
      "Architecture & Latency",
      "Cost & Self-Hosting Economics",
      "Developer Experience & Type Safety",
    ]);

    const findings = [];
    for (const angle of angles) {
      const result = await step.invoke(`angle-${angle.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, {
        function: summarizeAngle,
        data: { topic: event.data.topic, angle },
      });
      findings.push(result);
    }

    const report = await step.run("compile-report", async () => ({
      requestId: event.data.requestId,
      topic: event.data.topic,
      sections: findings,
      generatedAt: new Date().toISOString(),
    }));

    return report;
  }
);

const handler = serve({
  client: vein,
  functions: [deepResearch, summarizeAngle],
});

Bun.serve({
  port: PORT,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/inngest") return handler.fetch(req);
    if (u.pathname === "/start" && req.method === "POST") {
      return req.json().then(async (body: any) => {
        const res = await vein.send({
          name: "research/requested",
          data: {
            requestId: body.requestId ?? crypto.randomUUID(),
            topic: body.topic ?? "Zero-GC Durable Execution",
          },
        });
        return Response.json({ ok: true, ...res });
      });
    }
    return Response.json({
      example: "ai-research-pipeline",
      endpoints: { serve: "/api/inngest", trigger: "POST /start" },
    });
  },
});

console.log(`[ai-research-pipeline] listening on http://127.0.0.1:${PORT}/api/inngest`);
