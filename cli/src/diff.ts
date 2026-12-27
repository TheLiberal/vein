import { isDeepStrictEqual as equal } from "node:util";
import { apiJson } from "./http.js";

type Run = Record<string, any>;
const clip = (s: string, n = 64) => (s.length > n ? s.slice(0, n) + "…" : s);
function change(a: unknown, b: unknown) {
  if (equal(a, b)) return null;
  const before = JSON.stringify(a ?? null),
    after = JSON.stringify(b ?? null);
  return {
    before: clip(before, 256),
    after: clip(after, 256),
    truncated: before.length > 256 || after.length > 256,
  };
}
function duration(run: Run) {
  const { startedAtMs: start, endedAtMs: end } = run;
  return start > 0 && end >= start ? end - start : null;
}
function order(run: Run): string[] {
  const telemetry = Array.isArray(run.stepTelemetry)
    ? run.stepTelemetry
        .map((s: any) => s.id)
        .filter((id: unknown) => typeof id === "string")
    : [];
  return [...new Set<string>([...telemetry, ...Object.keys(run.steps ?? {})])];
}
export function compareRuns(a: Run, b: Run) {
  const left = order(a),
    right = order(b);
  const old = new Set(left),
    current = new Set(right);
  const common = left.filter((id) => current.has(id));
  const first = duration(a),
    second = duration(b);
  const result = {
    status: [a.status, b.status].map((s) => clip(String(s), 32)),
    durationDeltaMs: first === null || second === null ? null : second - first,
    trigger: change(a.event, b.event),
    error: change(a.error, b.error),
    orderChanged: !equal(
      common,
      right.filter((id) => old.has(id)),
    ),
  };
  const groups = {
    added: right.filter((id) => !old.has(id)),
    removed: left.filter((id) => !current.has(id)),
    changed: common.filter((id) => !equal(a.steps?.[id], b.steps?.[id])),
    before: left,
    after: right,
  };
  // Account for JSON escaping and indentation even for hostile step IDs.
  for (let limit = 12; limit >= 0; limit--) {
    const steps = Object.fromEntries(
      Object.entries(groups).map(([key, ids]) => [
        key,
        { count: ids.length, ids: ids.slice(0, limit).map((id) => clip(id)) },
      ]),
    );
    const out = {
      ...result,
      steps,
      truncated:
        result.trigger?.truncated ||
        result.error?.truncated ||
        Object.values(groups).some(
          (ids) => ids.length > limit || ids.some((id) => id.length > 64),
        ),
    };
    if (Buffer.byteLength(JSON.stringify(out, null, 2)) <= 8192) return out;
  }
  return { status: result.status, truncated: true };
}
export async function diffRuns(
  api: string,
  runA: string,
  runB: string,
  signal?: AbortSignal,
) {
  const ids = [runA, runB];
  if (
    !ids.every((id) => id && !id.startsWith("--") && id !== "." && id !== "..")
  )
    throw Error("Expected two run IDs");
  const [a, b] = await Promise.all(
    ids.map((id) =>
      apiJson(api + "/v1/runs/" + encodeURIComponent(id), { signal }),
    ),
  );
  return compareRuns(a, b);
}
