import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { command, readCellJSON } from "../control-plane/proxy";
import { requireThat } from "../control-plane/service";
type Row = Record<string, any>;
const held = 8640000000000000;
function paused(db: Database, env: string, id: string) {
  return (
    !!db
      .query(
        "select 1 from sqlite_master where type='table' and name='cloud_paused'",
      )
      .get() &&
    !!db
      .query("select 1 from cloud_paused where env=? and fn_id=?")
      .get(env, id)
  );
}

// Hold dispatch, including new cron runs. Keep the original deadline for resume.
// Grouping uses run_after_ms as a mutable window, so fail closed for those functions.
function pause(db: Database, b: Row, on: boolean) {
  const args = [b.env, b.functionId];
  const fn = db
    .query(
      "select debounce_json,batch_events_json from functions where env=? and id=?",
    )
    .get(...args) as Row;
  requireThat(fn, 404);
  if (on) {
    requireThat(!fn.debounce_json && !fn.batch_events_json, 409);
    requireThat(
      !db
        .query(
          "select 1 from runs where env=? and fn_id=? and status in ('BATCHING','DEBOUNCING') limit 1",
        )
        .get(...args),
      409,
    );
  }
  installPauseRules(db);
  if (on) {
    db.run("insert or ignore into cloud_paused values(?,?)", args);
    db.run(
      "update runs set run_after_ms=run_after_ms where env=? and fn_id=? and status in ('QUEUED','SLEEPING','BATCHING','DEBOUNCING')",
      args,
    );
  } else {
    db.run("delete from cloud_paused where env=? and fn_id=?", args);
    db.run(
      `update runs set run_after_ms=(select due from cloud_due where id=runs.id) where env=? and fn_id=? and run_after_ms=${held} and id in (select id from cloud_due)`,
      args,
    );
    db.run(
      "delete from cloud_due where id in (select id from runs where env=? and fn_id=?)",
      args,
    );
  }
  return { paused: on };
}

export function blockers(r: Row, active: Row[]) {
  const rules = JSON.parse(r.concurrency_json || "[]");
  const list = Array.isArray(rules) ? rules : [rules];
  const keys = (row: Row) =>
    list.length > 1 ? JSON.parse(row.concurrency_key) : [row.concurrency_key];
  return list.flatMap((rule, i) => {
    if (!(rule?.limit > 0)) return [];
    const key = rule.key ? keys(r)[i] : null;
    const holders = active
      .filter((h) => !rule.key || keys(h)[i] === key)
      .map((h) => h.id);
    return holders.length >= rule.limit
      ? [{ rule: rule.key || "function", key, limit: rule.limit, holders }]
      : [];
  });
}
function why(db: Database, id: string) {
  const r = db
    .query(
      "select r.env,r.fn_id,r.status,r.run_after_ms,r.throttle_deferred,r.waiting_child_id,r.concurrency_key,f.concurrency_json from runs r left join functions f on r.env=f.env and r.fn_id=f.id where r.id=?",
    )
    .get(id) as Row;
  requireThat(r, 404);
  const wait = db
    .query(
      "select event_name name,if_expr filter,expires_at_ms expiresAtMs from event_waiters where run_id=?",
    )
    .get(id);
  const active = db
    .query(
      "select id,concurrency_key from runs where env=? and fn_id=? and status='RUNNING' and id<>?",
    )
    .all(r.env, r.fn_id, id) as Row[];
  const due =
    r.run_after_ms === held
      ? (db.query("select due from cloud_due where id=?").get(id) as Row)?.due
      : r.run_after_ms;
  return {
    env: r.env,
    status: r.status,
    paused: paused(db, r.env, r.fn_id),
    wait,
    child: r.waiting_child_id,
    throttleResetMs: r.throttle_deferred ? due : null,
    due,
    blocking: blockers(r, active),
  };
}

// A sync updates the registration timestamp even for identical code. Rebuild
// partitions from the current rules for older runs. Only support the subset
// of Blood selectors whose exact wire representation we can reproduce.
function refreshKeys(db: Database, row: Row, fn: Row) {
  requireThat(!fn.singleton_json || fn.singleton_json === "null", 409);
  if (fn.updated_at_ms < row.created_at_ms) return;
  const rules = JSON.parse(fn.concurrency_json || "[]");
  const throttle = JSON.parse(fn.throttle_json || "null");
  function key(rule: Row) {
    const expr = rule?.key;
    if (expr == null) return "";
    requireThat(
      typeof expr === "string" &&
        /^(event|data)(\.[a-zA-Z0-9_$-]+)+$/.test(expr.trim()),
      409,
    );
    const path = "$." + expr.trim().replace(/^event\./, "");
    const result = db
      .query("select ?1 -> ?2 as raw")
      .get(row.event_json, path) as Row;
    if (!result.raw || result.raw === "null") return "";
    if (result.raw.startsWith('"')) return JSON.parse(result.raw);
    requireThat(!/^[{[]/.test(result.raw), 409);
    return result.raw;
  }
  const keys = (Array.isArray(rules) ? rules : [rules]).map(key);
  const partition = throttle?.key != null ? "k:" + key(throttle) : "";
  db.run(
    "update runs set concurrency_key=?,throttle_key=?,singleton_key='' where id=?",
    [
      keys.length > 1 ? JSON.stringify(keys) : (keys[0] ?? ""),
      partition,
      row.id,
    ],
  );
}

// Restrict replay to terminal runs without attached parents or active children.
function rewind(db: Database, id: string, b: Row) {
  const row = db
    .query(
      `select r.id,r.steps_json,r.event_json,r.created_at_ms,f.updated_at_ms,f.concurrency_json,f.throttle_json,f.singleton_json from runs r join functions f on f.id=r.fn_id and f.env=r.env
 where r.id=? and r.ended_at_ms=? and r.status in ('FAILED','COMPLETED','CANCELLED')
 and r.legacy_step_ids=0 and r.origin_parent_id='' and r.parent_run_id='' and r.is_failure_run=0
 and r.batch_count=1
 and not exists(select 1 from runs where parent_run_id=r.id)
 and not exists(select 1 from event_waiters where run_id=r.id)`,
    )
    .get(id, b.endedAtMs) as Row;
  requireThat(row, 409);
  refreshKeys(db, row, row);
  let memo = "{}";
  if (b.stepId) {
    const steps = JSON.parse(row.steps_json);
    requireThat(!steps[b.stepId]?.data?.data?.__vein_enc_v1, 409);
    requireThat(Object.hasOwn(steps, b.stepId), 409);
    if (steps[b.stepId]?.data?.__vein_enc_v1)
      requireThat(b.data?.__vein_enc_v1 === true, 400);
    // Blood appends memoized results in completion order. Preserve raw JSON
    // before the chosen key (including integers outside JS safe range).
    const prefix = db
      .query("select key,value from json_each(?) order by id")
      .all(row.steps_json) as Row[];
    const idx = prefix.findIndex((s) => s.key === b.stepId);
    requireThat(idx >= 0, 409);
    const saved = prefix
      .slice(0, idx)
      .map((s) => JSON.stringify(s.key) + ":" + s.value);
    saved.push(
      JSON.stringify(b.stepId) + ":" + JSON.stringify({ data: b.data }),
    );
    memo = "{" + saved.join(",") + "}";
  }
  db.run(
    `update runs set steps_json=?,step_telemetry='',status='QUEUED',attempt=0,run_after_ms=?,throttle_deferred=0,
 output_json='null',error_json='',start_timeout_at_ms=0,started_at_ms=0,waiting_child_id='',claimed_at_ms=0,
 claim_gen=claim_gen+1,reclaimed=1,ended_at_ms=0,replay_count=replay_count+1 where id=?`,
    [memo, Date.now(), id],
  );
  return { status: "replayed" };
}

// A count alone cannot authorize a different set of runs. Read the ordered
// generations and mutate under one SQLite write lock, including on retries.
function bulk(db: Database, path: string, b: Row) {
  const cancel = path.endsWith("cancel-fn");
  const eligible = cancel
    ? "status in ('QUEUED','RUNNING','SLEEPING','WAITING','DEBOUNCING','BATCHING')"
    : "status='FAILED'";
  const where = "env=? and fn_id=? and " + eligible;
  const args = [b.env, b.functionId];
  const hash = createHash("sha256");
  let linked = false,
    count = 0;
  // A debounced or batched run can gain new events without changing its ID
  // or claim generation. Stream the membership into the preview digest.
  const rows = db
    .query(
      `select id,claim_gen,ended_at_ms,parent_run_id,event_id,batch_count,
    case when status in ('DEBOUNCING','BATCHING') then events_json end as members
    from runs where ${where} order by id limit 10001`,
    )
    .iterate(...args);
  for (const record of rows) {
    const row = record as Row;
    requireThat(++count <= 10000, 413);
    linked ||= !!row.parent_run_id;
    hash.update(JSON.stringify(row));
  }
  const snapshot = hash.digest("hex");
  if (path.startsWith("preview/"))
    return { dryRun: true, affectedRuns: count, snapshot };
  requireThat(count && snapshot === b.snapshot, 409);
  // Linked invocations require native parent wakeup. Never strand a parent.
  requireThat(!linked, 409);
  if (cancel) {
    db.run(
      `delete from event_waiters where run_id in (select id from runs where ${where})`,
      args,
    );
    db.run(
      `update runs set status='CANCELLED',waiting_child_id='',ended_at_ms=?,claimed_at_ms=0,claim_gen=claim_gen+1,
 reclaimed=case when status='RUNNING' then 1 else reclaimed end where ${where}`,
      [Date.now(), ...args],
    );
  } else {
    const fn = db
      .query(
        "select updated_at_ms,singleton_json,throttle_json,concurrency_json from functions where env=? and id=?",
      )
      .get(...args) as Row;
    requireThat(fn, 409);
    const failed = db
      .query(
        `select id,created_at_ms,event_json from runs where ${where} order by id`,
      )
      .iterate(...args);
    for (const run of failed) refreshKeys(db, run as Row, fn);
    db.run(
      `update runs set status='QUEUED',throttle_deferred=0,attempt=0,run_after_ms=?,error_json='',start_timeout_at_ms=0,
 started_at_ms=0,waiting_child_id='',claimed_at_ms=0,claim_gen=claim_gen+1,reclaimed=1,ended_at_ms=0 where ${where}`,
      [Date.now(), ...args],
    );
  }
  return { status: cancel ? "cancelled" : "replayed", count };
}

export function localCommand(
  file: string,
  path: string,
  b: Row,
  active: () => boolean,
) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run("pragma wal_autocheckpoint=0");
    db.run("pragma busy_timeout=100");
    const tx = db.transaction(() => {
      requireThat(active(), 503);
      const id = path.split("/")[1];
      if (path === "functions")
        return b.data.map((f: Row) => ({
          ...f,
          paused: paused(db, f.env, f.id),
          crons: db
            .query(
              "select cron_expr expression,next_fire_ms nextFireMs from cron_state where env=? and fn_id=?",
            )
            .all(f.env, f.id),
        }));
      if (path.endsWith("/why")) return why(db, id);
      const result =
        path.startsWith("bulk/") || path.startsWith("preview/")
          ? bulk(db, path, b)
          : path.endsWith("/step") || path.endsWith("/replay")
            ? rewind(db, id, b)
            : pause(db, b, path === "functions/pause");
      requireThat(active(), 503);
      return result;
    });
    return path === "functions" || path.endsWith("/why")
      ? tx.deferred()
      : tx.immediate();
  } finally {
    db.close();
  }
}

export async function consoleRequest(
  raw: ArrayBuffer,
  cell: {
    admin: string;
    event: string;
    file: string;
    epoch: number;
    slot: number;
  },
  active: () => boolean,
  send: typeof fetch = fetch,
) {
  try {
    const { route, input } = JSON.parse(new TextDecoder().decode(raw));
    const preview = route.startsWith("preview/");
    const cmd = command(
      preview ? route.replace("preview/", "bulk/") : route,
      input,
    );
    requireThat(active(), 503);
    const origin = "http://10.77." + cell.slot + ".2:8288";
    if (
      preview ||
      route.startsWith("bulk/") ||
      route.endsWith("/replay") ||
      route.startsWith("functions/") ||
      route.endsWith("/why") ||
      route.endsWith("/step")
    ) {
      const result = localCommand(cell.file, route, input, active);
      // Blood 0.5 has no standalone wake endpoint. A non-empty ingest wakes
      // its idle reactor. Use an isolated, unguessable environment so no
      // tenant function or event waiter can match the control event.
      if (result.status === "replayed" || route === "functions/unpause") {
        const nonce = crypto.randomUUID();
        const wake = await send(origin + "/e/" + cell.event, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(2500),
          headers: {
            "content-type": "application/json",
            "x-vein-cell-epoch": String(cell.epoch),
            "x-inngest-env": "console-" + nonce,
          },
          body: JSON.stringify({ name: "vein/console.wake", id: nonce }),
        }).catch(() => null);
        result.wakePending = !wake?.ok;
      }
      return Response.json(result);
    }
    const event = route === "events/send";
    const path = event
      ? "/e/" + cell.event
      : "/v1/" + cmd.path + (cmd.query ? "?" + cmd.query : "");
    const r = await send(origin + path, {
      method: cmd.body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "x-vein-cell-epoch": String(cell.epoch),
        ...(event
          ? { "x-inngest-env": cmd.env! }
          : { authorization: "Bearer " + cell.admin }),
      },
      body: JSON.stringify(cmd.body),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    requireThat(r.ok, r.status);
    const data = (await readCellJSON(r)) as Row;
    requireThat(active(), 503);
    return Response.json(
      route === "functions"
        ? { data: localCommand(cell.file, route, data, active) }
        : data,
    );
  } catch (e) {
    return e instanceof Response ? e : new Response(null, { status: 503 });
  }
}

export function installPauseRules(db:Database) {
  db.run(
    "create table if not exists cloud_paused(env text,fn_id text,primary key(env,fn_id))",
  );
  db.run(
    "create table if not exists cloud_due(id text primary key,due integer)",
  );
  for (const op of ["insert", "update"]) {
    db.run(`create trigger if not exists cloud_hold_${op} after ${op === "insert" ? "insert" : "update of status,run_after_ms"} on runs
 when new.status in ('QUEUED','SLEEPING','BATCHING','DEBOUNCING') and new.run_after_ms<>${held}
 and exists(select 1 from cloud_paused where env=new.env and fn_id=new.fn_id)
 begin
 delete from cloud_due where id=new.id; insert into cloud_due values(new.id,new.run_after_ms);
 update runs set run_after_ms=${held} where id=new.id;
 end`);
  }
  db.run(
    "create trigger if not exists cloud_forget after delete on runs begin delete from cloud_due where id=old.id; end",
  );
  db.run(
    "create trigger if not exists cloud_unpause after delete on functions begin delete from cloud_paused where fn_id=old.id and env=old.env; end",
  );
  // Reject a change to grouping rules until held deadlines are restored.
  db.run(`create trigger if not exists cloud_group_guard before insert on functions
    when (new.debounce_json<>'' or new.batch_events_json<>'') and exists
    (select 1 from cloud_paused where env=new.env and fn_id=new.id)
    begin select raise(abort,'Resume dispatch before enabling grouping'); end`);
}
