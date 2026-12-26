import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import ip from "ipaddr.js";
import { open, seal } from "./plans";
import { Service, requireThat, isId } from "./service";

const validEnv = (env: unknown) =>
  typeof env === "string" && /^[\w-]{1,64}$/.test(env);
const count = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const context = (r: any) => [r.tenant, r.env, r.kind, r.channel].join(":");
export function destination(channel: string, target: string) {
  requireThat(typeof target === "string" && target.length <= 2048, 400);
  if (channel === "pagerduty") {
    requireThat(/^[a-zA-Z0-9]{32}$/.test(target), 400);
    return new URL("https://events.pagerduty.com/v2/enqueue");
  }
  requireThat(URL.canParse(target), 400);
  const url = new URL(target);
  requireThat(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.hash &&
      /^[a-z0-9.-]+$/.test(url.hostname) &&
      !ip.isValid(url.hostname),
    400,
  );
  requireThat(
    channel === "webhook" ||
      (channel === "slack" &&
        url.hostname === "hooks.slack.com" &&
        url.pathname.startsWith("/services/")) ||
      (channel === "discord" &&
        url.hostname === "discord.com" &&
        url.pathname.startsWith("/api/webhooks/")),
    400,
  );
  return url;
}
export class DeliveryError extends Error {
  constructor(readonly status: number) {
    super("delivery rejected");
  }
}
// Pin DNS for the socket and retain the original TLS SNI. Never follow redirects.
async function post(url: URL, body: string, headers: Record<string, string>) {
  const answers = await lookup(url.hostname, { all: true, family: 4 });
  requireThat(
    answers.length &&
      answers.every((a) => ip.parse(a.address).range() === "unicast"),
  );
  await new Promise<void>((resolve, reject) => {
    const out = request(
      {
        host: answers[0].address,
        servername: url.hostname,
        agent: false,
        method: "POST",
        path: url.pathname + url.search,
        headers: { ...headers, host: url.hostname },
        signal: AbortSignal.timeout(6000),
      },
      (res) => {
        res.destroy();
        const status = res.statusCode ?? 500;
        if (status >= 200 && status < 300) resolve();
        else reject(new DeliveryError(status));
      },
    );
    out.on("error", reject);
    out.end(body);
  });
}
export async function deliver(
  rule: any,
  target: string,
  key: string,
  send = post,
) {
  const url = destination(rule.channel, target);
  const event = JSON.parse(rule.payload);
  const link =
    "https://app.vein.run/#/tenants/" +
    rule.tenant +
    "/" +
    rule.env +
    (event.run ? "/runs/" + encodeURIComponent(event.run) : "");
  const replay = event.run ? link + "?replay=1" : undefined;
  const text =
    "Vein " +
    rule.kind +
    " (" +
    rule.env +
    ") " +
    link +
    (replay ? " Replay: " + replay : "");
  const content = {
    slack: { text },
    discord: { content: text, allowed_mentions: { parse: [] } },
    pagerduty: {
      routing_key: target,
      event_action: "trigger",
      dedup_key: "vein-" + rule.id,
      payload: {
        summary: text,
        source: rule.tenant,
        severity: "error",
        custom_details: event,
      },
    },
    webhook: {
      id: String(rule.id),
      tenant: rule.tenant,
      env: rule.env,
      kind: rule.kind,
      event,
      link,
      replay,
    },
  };
  const body = JSON.stringify(content[rule.channel as keyof typeof content]);
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", key)
    .update(time + "." + body)
    .digest("hex");
  await send(url, body, {
    "content-type": "application/json",
    "x-vein-timestamp": time,
    "x-vein-signature": signature,
  });
}
export class Alerts {
  constructor(readonly service: Service) {}
  async rule(owner: string, b: any) {
    const { id, env, kind, channel, target, threshold = 1 } = b;
    requireThat(
      validEnv(env) &&
        ["run_failed", "dlq", "spend_cap", "backup_stale"].includes(kind) &&
        count(threshold) &&
        threshold > 0 &&
        threshold <= 2147483647,
      400,
    );
    const args = [id, env, kind, channel];
    const db = this.service.db;
    requireThat(
      (
        await db.query("select 1 from tenants where id=$1 and owner=$2", [
          id,
          owner,
        ])
      ).length,
      404,
    );
    if (b.remove === true) {
      await db.query(
        "delete from destinations where tenant=$1 and env=$2 and kind=$3 and channel=$4",
        args,
      );
      return {};
    }
    destination(channel, target);
    const label = context({ ...b, tenant: id });
    await db.transaction(async (q) => {
      await q("select id from tenants where id=$1 for update", [id]);
      const [limit] = await q(
        "select count(*)::int n from destinations where tenant=$1 and (env,kind,channel)<>($2,$3,$4)",
        args,
      );
      requireThat(limit.n < 32, 429);
      await q(
        "insert into destinations values($1,$2,$3,$4,$5,$6) on conflict(tenant,env,kind,channel) do update set threshold=$5,ciphertext=$6",
        [
          ...args,
          threshold,
          seal(this.service.derive("alerts"), label, target),
        ],
      );
    });
    return { signingKey: this.service.derive("signature:" + label) };
  }
  async report(host: string, b: any) {
    const {
      id,
      epoch,
      operation,
      env,
      runs,
      steps,
      storageBytes,
      egressBytes,
      dlq,
      failed = [],
    } = b;
    requireThat(
      isId(operation) &&
        validEnv(env) &&
        [runs, steps, storageBytes, egressBytes, dlq].every(count) &&
        dlq <= 2147483647 &&
        Array.isArray(failed) &&
        failed.length <= 100 &&
        failed.every((v) => typeof v === "string" && /^[\w-]{1,128}$/.test(v)),
      400,
    );
    await this.service.db.transaction(async (q) => {
      requireThat(
        (
          await q(
            "select 1 from cell_placement join epochs using(tenant,epoch) where tenant=$1 and epoch=$2 and host=$3 for share",
            [id, epoch, host],
          )
        ).length,
        403,
      );
      if (
        !(
          await q(
            "insert into usage_ledger values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing returning tenant",
            [id, operation, env, runs, steps, storageBytes, egressBytes, dlq],
          )
        ).length
      )
        return;
      await q(
        `insert into notifications(tenant,env,kind,channel,occurrence,payload)
 select tenant,env,kind,channel,run,json_build_object('run',run)::text from destinations cross join jsonb_array_elements_text($3::jsonb) as f(run)
 where tenant=$1 and env=$2 and kind='run_failed' on conflict do nothing`,
        [id, env, JSON.stringify(failed)],
      );
      await q(
        `insert into notifications(tenant,env,kind,channel,occurrence,payload) select tenant,env,kind,channel,to_char(now(),'YYYY-MM-DD-HH24'),$4 from destinations where tenant=$1 and env=$2 and kind='dlq' and threshold<=$3 on conflict do nothing`,
        [id, env, dlq, JSON.stringify({ dlq })],
      );
    });
  }
  async flush(send = post) {
    const db = this.service.db;
    await db.query(`insert into notifications(tenant,env,kind,channel,occurrence,payload)
 select tenant,env,kind,channel,to_char(now(),'YYYY-MM-DD-HH24'),json_build_object('lastBackup',backup_at)::text from destinations join cell_placement using(tenant) join tenants t on t.id=tenant where kind='backup_stale' and coalesce(backup_at,t.reserved_at)<now()-threshold*interval '1 second' on conflict do nothing`);
    const batch = await db.query(`with ranked as (
 select id,row_number() over(partition by tenant order by retry_at,id) as position
 from notifications where retry_at<=now()
 ), due as (
 select n.id from notifications n join ranked using(id) join tenants t on t.id=n.tenant
 where n.retry_at<=now() order by position,t.alert_served nulls first,n.retry_at,n.id
 limit 8 for update of n skip locked
 ), claimed as (
 update notifications n set attempts=attempts+1,
 retry_at=case when attempts<5 then now()+interval '60 seconds'*power(2,attempts) end
 from due,destinations d where n.id=due.id and (n.tenant,n.env,n.kind,n.channel)=(d.tenant,d.env,d.kind,d.channel) returning n.*,d.ciphertext
 ), served as (
 update tenants set alert_served=now() where id in (select tenant from claimed)
 ) select * from claimed`);
    await Promise.all(
      batch.map(async (r) => {
        const label = context(r);
        try {
          await deliver(
            r,
            open(this.service.derive("alerts"), label, r.ciphertext),
            this.service.derive("signature:" + label),
            send,
          );
          await db.query("update notifications set retry_at=null where id=$1", [
            r.id,
          ]);
        } catch (error) {
          if (
            error instanceof DeliveryError &&
            [400, 401, 403, 404, 410].includes(error.status)
          )
            await db.query(
              "update notifications set retry_at=null where id=$1",
              [r.id],
            );
          console.error("Alert delivery failed", r.id);
        }
      }),
    );
  }
  async metrics(owner: string, id: string, otlp: boolean) {
    const rows = await this.service.db.query(
      `select env,sum(runs)::text runs,sum(steps)::text steps,(array_agg(storage_bytes order by recorded_at desc))[1]::text storage_bytes,sum(egress_bytes)::text egress_bytes,(array_agg(dlq order by recorded_at desc))[1]::text dlq from tenants t left join usage_ledger u on u.tenant=t.id where t.owner=$1 and t.id=$2 group by env`,
      [owner, id],
    );
    requireThat(rows.length, 404);
    const names = ["runs", "steps", "storage_bytes", "egress_bytes", "dlq"];
    const timeUnixNano = String(BigInt(Date.now()) * 1000000n);
    const metrics = names.map((name) => ({
      name: "vein_" + name,
      gauge: {
        dataPoints: rows.map((r) => ({
          timeUnixNano,
          asInt: r[name] ?? "0",
          attributes: [
            { key: "tenant", value: { stringValue: id } },
            { key: "env", value: { stringValue: r.env ?? "prod" } },
          ],
        })),
      },
    }));
    if (otlp)
      return Response.json({
        resourceMetrics: [
          { scopeMetrics: [{ scope: { name: "vein.cloud" }, metrics }] },
        ],
      });
    return new Response(
      metrics
        .map(
          (m) =>
            "# TYPE " +
            m.name +
            " gauge\n" +
            m.gauge.dataPoints
              .map(
                (p) =>
                  m.name +
                  '{tenant="' +
                  id +
                  '",env="' +
                  p.attributes[1].value.stringValue +
                  '"} ' +
                  p.asInt +
                  "\n",
              )
              .join(""),
        )
        .join(""),
      { headers: { "content-type": "text/plain; version=0.0.4" } },
    );
  }
}
