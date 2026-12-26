// Run with Bun from a checkout containing the v0.4.2 tag. CI uses the checked-in DB.
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const source = execFileSync("git", ["show", "v0.4.2:engine/store.blood"], { encoding: "utf8" });
const schema = source.match(/let schema = r#"([\s\S]*?)"#/)![1];
const db = new Database(":memory:");
db.exec("PRAGMA page_size=1024");
db.exec(schema);
const url = "http://127.0.0.1:1/api/inngest";
const now = 1700000000000;
const future = 4102444800000;
db.run("INSERT INTO apps(id,name,url,env,synced_at_ms) VALUES('app','app',?,'prod',?)", [url, now]);
db.run(`INSERT INTO functions(id,app_id,slug,name,app_url,triggers_json,updated_at_ms)
        VALUES('job','app','job','job',?,'[{"event":"start"},{"cron":"0 0 1 1 *"}]',?)`, [url, now]);
db.run(`UPDATE functions SET retries=5, concurrency_json='[{"limit":12}]',
        throttle_json='{"limit":100,"period":"1h"}', rate_limit_json='{"limit":20,"period":"1h"}',
        config_json='{"id":"job","name":"job"}'`);
db.run("INSERT INTO throttle_buckets VALUES('rl:job:',3,?)", [now]);
db.run("INSERT INTO function_events VALUES('prod','start','job')");
db.run("INSERT INTO cron_state(fn_id,cron_expr,next_fire_ms) VALUES('job','0 0 1 1 *',?)", [future]);
db.run("INSERT INTO realtime_messages(channel,topic,data_json,created_at_ms) VALUES('jobs','done','{}',?)", [now]);
for (const status of ["FAILED", "RUNNING", "QUEUED", "SLEEPING", "WAITING", "COMPLETED"]) {
  const id = status.toLowerCase();
  const chain = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["prior-" + i, i]));
  const inline = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["inline-" + i, i]));
  const steps = {
    failed: { saved: 17, infer: true, prep: true, charge: "B" },
    queued: { prior: 42 },
    running: { ...chain, ...inline, deliver: "A", send: "A", prep: true, nap: null, charge: 10, "literal:1": 30 },
    sleeping: { ...chain, ...inline, deliver: "A", "deliver:1": "B", send: "A", "send:1": "B", prep: true, charge: 10, "charge:1": 20, "literal:1": 30, nap: null },
    waiting: { prior: 7, "__vein:fetch:0": 33, check: { error: null }, bad: { error: "boom" }, duplicate: { error: { code: "DUPLICATE" } },
      failed: { error: { message: "legacy" } }, numeric: { error: { message: 404 } }, child: { data: "preserved" } },
  };
  const event = JSON.stringify({ id: "ev-" + id, name: "start", data: { id }, ts: now });
  db.run("INSERT INTO events(id,name,data_json,ts_ms,raw_json,received_at_ms) VALUES(?,'start',?,?,?,?)",
    ["ev-" + id, JSON.stringify({ id }), now, event, now]);
  db.run(`INSERT INTO runs(id,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,
          steps_json,output_json,created_at_ms,started_at_ms,ended_at_ms)
          VALUES(?,'job',?,?,?,?,?,?,?,?,?,?,?)`,
    [id, url, "ev-" + id, event, "[" + event + "]", status, now,
     JSON.stringify(steps[id as keyof typeof steps] ?? {}), status === "COMPLETED" ? '"original"' : 'null',
     now, status === "QUEUED" ? 0 : now, ["COMPLETED", "FAILED"].includes(status) ? now : 0]);
}
db.run(`UPDATE runs SET error_json='{"message":"retry"}' WHERE status='FAILED'`);
db.run(`INSERT INTO event_waiters(id,run_id,step_id,event_name,expires_at_ms,created_at_ms)
        VALUES('wait','waiting','__vein:resume','wake',?,?)`, [future, now]);
writeFileSync(new URL("./vein-v0.4.2.db", import.meta.url), db.serialize());
db.close();
