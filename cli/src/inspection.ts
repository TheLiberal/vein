import { apiJson, queryString } from "./http.js";

export function runPath(runId: string, stepId?: string) {
  if (runId === "." || runId === "..") throw Error("Invalid path segment");
  const path = "/v1/runs/" + encodeURIComponent(runId);
  if (!stepId) return path;
  // Blood rejects encoded separators and dot segments before route dispatch.
  if (!/^[\w-]+$/.test(stepId)) return path + "?" + queryString({ stepId });
  return path + "/steps/" + stepId;
}

export async function logs(api: string, args: Record<string, any>, signal?: AbortSignal) {
  const { runId, stepId, level, search, limit = 50, cursor } = args;
  const query = queryString({ stepId, level, q: search, limit, cursor });
  const result = await apiJson(api + runPath(runId) + "/logs?" + query, { signal });
  if (!Array.isArray(result?.logs) || !Object.hasOwn(result, "nextCursor")) throw Error("Expected a run log page");
  return result;
}

const budget = 24576;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
const hint = "Use vein_run with view=step and stepId for one result or view=logs for filtered logs.";

// Bound the serialized MCP response even against older engines and offline snapshots.
export function inspect(run: any, args: Record<string, any>) {
  if (args.stepId) {
    if (!Object.hasOwn(run.steps ?? {}, args.stepId)) throw Error("Step not found");
    return run.steps[args.stepId];
  }
  const compact = Array.isArray(run.steps);
  const steps = run.steps ?? {};
  if (!compact && !args.compact && !args.stepOffset && Object.keys(steps).length <= 50 && bytes(run) <= budget)
    return run;
  const timings = new Map(Array.isArray(run.stepTelemetry)
    ? run.stepTelemetry.map((t: any) => [t.id, t.durationMs])
    : Object.entries<any>(run.stepTelemetry ?? {}).map(([id, t]) => [id, t?.durationMs]));
  const summaries = compact
    ? steps
    : Object.entries<any>(steps).map(([stepId, value]) => ({
        stepId,
        status: value?.error ? "FAILED" : "COMPLETED",
        durationMs: timings.get(stepId) ?? null,
        outputBytes: bytes(value),
      }));
  const offset = args.stepOffset ?? 0;
  const page = [];
  let size = 0;
  for (const step of summaries.slice(offset, offset + 200)) {
    if (bytes(step) > budget - 2048) {
      if (!page.length)
        page.push({ stepOffset: offset, truncated: true, reason: "Step ID exceeds the response budget" });
      break;
    }
    size += bytes(step) + 1;
    if (size > budget - 2048) break;
    page.push(step);
  }
  const next = offset + page.length;
  return {
    id: run.id,
    functionId: run.functionId,
    env: run.env,
    status: run.status,
    attempt: run.attempt,
    compact: true,
    steps: page,
    totalSteps: summaries.length,
    nextStepOffset: next < summaries.length ? next : null,
    hint,
  };
}

export function logPage(page: any) {
  let size = 0;
  const logs = [];
  for (const entry of page.logs) {
    size += bytes(entry) + 1;
    if (size > budget - 1024) return { ...page, logs, nextCursor: logs.at(-1)?.id, truncated: true };
    logs.push(entry);
  }
  return page;
}

export function boundedText(value: any) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) <= budget) return text;
  return JSON.stringify({
    truncated: true,
    bytes: Buffer.byteLength(text),
    hint: "Use vein inspect RUN_ID --step STEP_ID locally for the full payload.",
    preview: text.slice(0, 3000),
  });
}
