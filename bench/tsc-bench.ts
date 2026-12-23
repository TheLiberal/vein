// Scientific TypeScript Compiler Benchmark: `inngest@3.54.0` vs `vein-sdk`
// Generates 620 functions (matching Acquisity's exact scale and 6-middleware stack)
// and runs `tsc --noEmit --extendedDiagnostics` against both SDKs on the same machine.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BENCH_DIR = join(import.meta.dir, ".bench-tmp");
const FN_COUNT = 620;

function generateFixture(sdkImport: string, dir: string) {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [
    `import { Inngest, InngestMiddleware, NonRetriableError } from "${sdkImport}";`,
    ``,
    `const mw1 = new InngestMiddleware({ name: "mw1", init: () => ({ onFunctionRun: () => ({ transformInput: () => ({ ctx: { tenantId: "t1" as string } }) }) }) });`,
    `const mw2 = new InngestMiddleware({ name: "mw2", init: () => ({ onFunctionRun: () => ({ transformInput: () => ({ ctx: { traceId: "tr1" as string } }) }) }) });`,
    `const mw3 = new InngestMiddleware({ name: "mw3", init: () => ({ onFunctionRun: () => ({ transformInput: () => ({ ctx: { publish: async (_ch: string, _d: unknown) => {} } }) }) }) });`,
    `const mw4 = new InngestMiddleware({ name: "mw4", init: () => ({ onFunctionRun: () => ({ transformInput: () => ({ ctx: { sentry: { captureException: (_e: unknown) => "id" } } }) }) }) });`,
    ``,
    `export const client = new Inngest({ id: "acquisity-bench", middleware: [mw1, mw2, mw3, mw4] });`,
    ``,
  ];

  for (let i = 0; i < FN_COUNT; i++) {
    lines.push(
      `export const fn_${i} = client.createFunction(`,
      `  { id: "job-${i}", retries: 3, concurrency: [{ limit: 5, key: "event.data.orgId" }], onFailure: async ({ event, error, tenantId, traceId }) => { void event.data.run_id; void error.message; void tenantId; void traceId; } },`,
      `  { event: "app/job.${i}" },`,
      `  async ({ event, step, tenantId, traceId, publish, sentry }) => {`,
      `    const a = await step.run("step-a-${i}", async () => ({ id: event.data.id as string, createdAt: new Date(), count: ${i}, tenantId, traceId }));`,
      `    await step.sleep("nap-${i}", "5s");`,
      `    const b = await step.run("step-b-${i}", async () => ({ ok: true, prev: a.count + 1 }));`,
      `    if (!b.ok) { sentry.captureException(new NonRetriableError("bad")); }`,
      `    await publish("ch", b);`,
      `    return { done: true, a, b };`,
      `  }`,
      `);`,
      ``
    );
  }

  writeFileSync(join(dir, "functions.ts"), lines.join("\n"));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["functions.ts"],
    })
  );
}

function runTsc(dir: string) {
  const proc = Bun.spawnSync(["bunx", "tsc", "-p", join(dir, "tsconfig.json"), "--extendedDiagnostics"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = proc.stdout.toString() + proc.stderr.toString();
  const extract = (label: string) => {
    const m = out.match(new RegExp(`${label}:\\s+(.+)`));
    return m ? m[1].trim() : "N/A";
  };
  return {
    exitCode: proc.exitCode,
    instantiations: extract("Instantiations"),
    types: extract("Types"),
    memory: extract("Memory used"),
    checkTime: extract("Check time"),
    totalTime: extract("Total time"),
  };
}

rmSync(BENCH_DIR, { recursive: true, force: true });

const inngestPath = "/Users/blaise/acquisity/node_modules/.bun/inngest@3.54.0+1e73fadbba9de9e4/node_modules/inngest";
const veinPath = join(import.meta.dir, "../sdk");

const dInngest = join(BENCH_DIR, "inngest");
const dVein = join(BENCH_DIR, "vein");

generateFixture(inngestPath, dInngest);
generateFixture(veinPath, dVein);

console.log(`Benchmarking ${FN_COUNT} durable functions with 4-middleware stack (tsc --extendedDiagnostics)...\n`);
const rInngest = runTsc(dInngest);
const rVein = runTsc(dVein);

console.log("inngest@3.54.0:", JSON.stringify(rInngest, null, 2));
console.log("vein-sdk@0.1.0:", JSON.stringify(rVein, null, 2));

rmSync(BENCH_DIR, { recursive: true, force: true });
