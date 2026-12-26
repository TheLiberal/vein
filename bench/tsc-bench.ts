// Scientific TypeScript Compiler Benchmark: `inngest@3.54.0` vs `@vein-dev/sdk`
// Generates 620 functions (matching Acquisity's exact scale and 4-middleware stack)
// and runs `tsc --noEmit --extendedDiagnostics` against both SDKs on the same machine.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const sdkDir = join(import.meta.dir, "../sdk");
const FN_COUNT = 620;
// TypeScript 5.9.3 reports 550,044. Allow ~9% headroom for SDK changes.
const MAX_INSTANTIATIONS = 600_000;

function generateFixture(sdkImport: string, dir: string) {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [
    `import { Inngest, InngestMiddleware, NonRetriableError } from ${JSON.stringify(sdkImport)};`,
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
  const proc = Bun.spawnSync([join(sdkDir, "node_modules/.bin/tsc"), "-p", join(dir, "tsconfig.json"), "--extendedDiagnostics"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = proc.stdout.toString() + proc.stderr.toString();
  if (proc.exitCode !== 0) throw new Error(out.slice(0, 2000));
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

// The comparison SDK is optional in CI. Locally, point INNGEST_PATH at
// an installed package directory or install inngest in an ancestor directory.
const dir = mkdtempSync(join(import.meta.dir, ".bench-tmp-"));
try {
  console.log(`Benchmarking ${FN_COUNT} durable functions with 4 middleware`);
  if (!process.argv.includes("--vein-only")) {
    const inngest = process.env.INNGEST_PATH ? resolve(process.env.INNGEST_PATH) : "inngest";
    const baseline = join(dir, "inngest");
    generateFixture(inngest, baseline);
    console.log("inngest", runTsc(baseline));
  }
  const vein = join(dir, "vein");
  generateFixture(sdkDir, vein);
  const result = runTsc(vein);
  console.log("@vein-dev/sdk", result);
  const count = Number(result.instantiations);
  if (!Number.isSafeInteger(count) || count <= 0 || count > MAX_INSTANTIATIONS) {
    throw new Error(`Expected 1–${MAX_INSTANTIATIONS} SDK instantiations, got ${result.instantiations}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
