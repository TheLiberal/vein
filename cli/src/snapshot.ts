// Open only for inspection. Starting an engine on a production copy could
// dispatch pending work to registered handlers.
import { DatabaseSync } from "node:sqlite";

export function inspectSnapshot(file: string, args: Record<string, any>) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const fields =
      "id, env, fn_id as functionId, status, attempt, max_attempts as maxAttempts, run_after_ms as runAfterMs, event_id as eventId";
    if (args.runId) {
      const row = db
        .prepare(
          `SELECT ${fields}, error_json, output_json, event_json, steps_json, step_telemetry,
        waiting_child_id, origin_parent_id FROM runs WHERE id=?`,
        )
        .get(args.runId) as Record<string, any>;
      if (!row) throw Error("Run not found");
      const {
        error_json,
        output_json,
        event_json,
        steps_json,
        step_telemetry,
        waiting_child_id,
        origin_parent_id,
        ...run
      } = row;
      const waiter = db
        .prepare("SELECT event_name, step_id, expires_at_ms FROM event_waiters WHERE run_id=?")
        .get(args.runId);
      return {
        ...run,
        error: JSON.parse(error_json || "null"),
        output: JSON.parse(output_json || "null"),
        steps: JSON.parse(steps_json),
        event: JSON.parse(event_json),
        stepTelemetry: JSON.parse("[" + step_telemetry + "]"),
        parentRunId: origin_parent_id || null,
        waitForEvent: waiter,
        blockingReason: waiter
          ? "waitForEvent: " + waiter.event_name
          : waiting_child_id
            ? "child run " + waiting_child_id
            : null,
      };
    }
    const limit = Number(args.limit ?? 25);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("Invalid limit");
    if (
      args.cursor !== undefined &&
      (!/^[1-9][0-9]*$/.test(args.cursor) || BigInt(args.cursor) > 9223372036854775807n)
    )
      throw Error("Invalid cursor");
    const rows = db
      .prepare(
        `SELECT ${fields}, cast(rowid as text) as cursor FROM runs
      WHERE rowid < CAST(? AS INTEGER) AND (?='' OR status=?) AND instr(fn_id,?)>0
      AND (?='' OR env=?) AND instr(lower(fn_id || event_json || output_json || error_json),lower(?))>0
      ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        args.cursor ?? "9223372036854775807",
        args.status ?? "",
        args.status ?? "",
        args.functionId ?? "",
        args.env ?? "",
        args.env ?? "",
        args.query ?? "",
        limit + 1,
      );
    return { data: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1].cursor : null };
  } finally {
    db.close();
  }
}
