import type Stripe from "stripe";
import type { DB, Query } from "./db";
import { requireThat, isId } from "./service";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const tiers = {
  free: { cents: 0, limit: 1 },
  pro: { cents: 2900, limit: 25 },
  enterprise: { cents: 9900, limit: 254 },
};
export function region(input: unknown = "iad") {
  const names = new Map([
    ["iad", "iad"],
    ["us-east", "iad"],
    ["fra", "fra"],
    ["eu-central", "fra"],
    ["sin", "sin"],
    ["ap-southeast", "sin"],
  ]);
  const host = typeof input === "string" && names.get(input);
  requireThat(host, 400);
  return host;
}
export function price(tier: unknown, cells: unknown) {
  requireThat(
    (tier === "free" || tier === "pro" || tier === "enterprise") &&
      typeof cells === "number" &&
      Number.isInteger(cells) &&
      cells > 0 &&
      cells <= tiers[tier].limit,
    400,
  );
  return tiers[tier].cents * cells;
}
export function seal(key: string, context: string, value: unknown) {
  const iv = randomBytes(12),
    c = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
  c.setAAD(Buffer.from(context));
  return Buffer.concat([
    iv,
    c.update(JSON.stringify(value)),
    c.final(),
    c.getAuthTag(),
  ]).toString("base64");
}
export function open(key: string, context: string, encrypted: string) {
  const buf = Buffer.from(encrypted, "base64"),
    d = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key, "hex"),
      buf.subarray(0, 12),
    );
  d.setAAD(Buffer.from(context));
  d.setAuthTag(buf.subarray(-16));
  return JSON.parse(
    Buffer.concat([d.update(buf.subarray(12, -16)), d.final()]).toString(),
  );
}
export function replica(b: any) {
  const { bucket, endpoint, region, accessKeyId, secretAccessKey } = b;
  requireThat(
    [bucket, endpoint, region, accessKeyId, secretAccessKey].every(
      (x) => typeof x === "string" && x.length < 256,
    ) &&
      /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) &&
      /^[A-Za-z0-9]{16,128}$/.test(accessKeyId) &&
      /^[A-Za-z0-9+/=]{32,128}$/.test(secretAccessKey) &&
      (region === "auto"
        ? /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(endpoint)
        : /^[a-z]{2}-[a-z]+-\d$/.test(region) &&
          endpoint === "https://s3." + region + ".amazonaws.com"),
    400,
  );
  return { bucket, endpoint, region, accessKeyId, secretAccessKey };
}
const home = "https://app.vein.run/#billing";
async function lock(q: Query, owner: string) {
  requireThat(
    (await q("select id from accounts where id=$1 for update", [owner])).length,
    403,
  );
  await q("insert into plans(owner) values($1) on conflict do nothing", [
    owner,
  ]);
  const [p] = await q(
    `select *,paid_until>now() and not exists(select 1 from invoice_adjustments where invoice=paid_invoice and (refunded or disputed)) active,
 (select count(*)::int from tenants join cell_placement on tenant=id where owner=$1 and reservation!='released') used,
 (select coalesce(sum(-cents),0)::int from billing_ledger l where owner=$1 and reference like 'reserve:%' and not exists(select 1 from billing_ledger x where x.reference='release:'||split_part(l.reference,':',2)) and created_at>=date_trunc('month',now() at time zone 'UTC') at time zone 'UTC') spent
 from plans where owner=$1 for update`,
    [owner],
  );
  return p;
}
export async function spend(q: Query, owner: string, total: number) {
  const [p] = await q("select soft,hard from plans where owner=$1", [owner]);
  requireThat(p.hard === null || total <= p.hard, 402);
  if (p.soft !== null && total >= p.soft)
    await q(
      `insert into notifications(tenant,env,kind,channel,occurrence,payload)
 select tenant,env,kind,channel,to_char(now(),'YYYY-MM'),$2 from destinations d join tenants t on d.tenant=t.id where t.owner=$1 and kind='spend_cap' on conflict do nothing`,
      [owner, JSON.stringify({ cents: total })],
    );
}
export async function reserve(q: Query, owner: string) {
  const p = await lock(q, owner);
  requireThat(
    !(
      await q(
        "select 1 from subscriptions where owner=$1 and not closed and subscription is null",
        [owner],
      )
    ).length,
  );
  if (p.tier === "prepaid") {
    await spend(q, owner, p.spent + 2900);
    requireThat(
      (
        await q(
          "update accounts set balance=balance-2900 where id=$1 and balance>=2900 returning id",
          [owner],
        )
      ).length,
      402,
    );
  } else {
    requireThat(p.used < p.cells && (p.tier === "free" || p.active), 402);
    await spend(q, owner, p.spent + price(p.tier, p.cells));
  }
  return p.tier;
}
export class Plans {
  constructor(readonly db: DB) {}
  async configure(owner: string, b: any) {
    const { soft = null, hard = null, autoTopup = false } = b;
    requireThat(
      [soft, hard].every(
        (v) =>
          v === null || (Number.isSafeInteger(v) && v >= 0 && v <= 2147483647),
      ) &&
        (soft === null || hard === null || soft <= hard) &&
        typeof autoTopup === "boolean" &&
        (!autoTopup || hard !== null),
      400,
    );
    return this.db.transaction(async (q) => {
      const p = await lock(q, owner);
      requireThat(
        !(
          await q(
            "select 1 from subscriptions where owner=$1 and not closed and subscription is null",
            [owner],
          )
        ).length,
      );
      requireThat(
        !(
          await q(
            "select 1 from checkout where owner=$1 and automatic and intent is null and not failed",
            [owner],
          )
        ).length,
      );
      requireThat(!b.free || (!p.used && !p.subscription));
      requireThat(
        !autoTopup || (!b.free && p.tier === "prepaid" && p.customer),
      );
      const total = p.spent + (p.subscription ? price(p.tier, p.cells) : 0);
      requireThat(hard === null || hard >= total, 400);
      await q(
        "update plans set soft=$2,hard=$3,auto_topup=$4,tier=case when $5 then 'free' else tier end,cells=case when $5 then 1 else cells end where owner=$1",
        [owner, soft, hard, autoTopup, b.free === true],
      );
      await spend(q, owner, total);
      return {};
    });
  }
  async customer(stripe: Stripe, owner: string) {
    return this.db.transaction(async (q) => {
      const p = await lock(q, owner);
      if (p.customer) return p.customer as string;
      const c = await stripe.customers.create(
        { metadata: { vein_owner: owner } },
        { idempotencyKey: "vein-customer:" + owner },
      );
      await q("update plans set customer=$2 where owner=$1", [owner, c.id]);
      return c.id;
    });
  }
  // Persist the PaymentIntent before confirmation. An ambiguous confirm can
  // be reconciled by id without creating another charge, even days later.
  async refill(stripe: Stripe, owner: string, operation: string) {
    requireThat(isId(operation), 400);
    const intent = await this.db.transaction(async (q) => {
      const p = await lock(q, owner);
      const [account] = await q("select balance from accounts where id=$1", [
        owner,
      ]);
      if (!p.auto_topup || account.balance >= 2900 || account.balance < 0)
        return;
      const [pending] = await q(
        "select pending_intent from checkout where owner=$1 and automatic and intent is null and not failed for update",
        [owner],
      );
      if (pending) return pending.pending_intent as string;
      if (
        (
          await q("select 1 from checkout where owner=$1 and operation=$2", [
            owner,
            operation,
          ])
        ).length
      )
        return;
      const [row] = await q(
        "select count(*)::int n from checkout where automatic and not failed and owner=$1 and initiated>=date_trunc('month',now() at time zone 'UTC') at time zone 'UTC'",
        [owner],
      );
      requireThat(
        (row.n + 1) * 2900 <= p.hard && p.spent + 2900 <= p.hard,
        402,
      );
      const c = await stripe.customers.retrieve(p.customer);
      requireThat(
        !c.deleted &&
          typeof c.invoice_settings.default_payment_method === "string",
        402,
      );
      const pi = await stripe.paymentIntents.create(
        {
          customer: p.customer,
          amount: 2900,
          currency: "usd",
          payment_method: c.invoice_settings.default_payment_method,
          payment_method_types: ["card"],
          metadata: { vein_owner: owner, vein_refill: operation },
        },
        { idempotencyKey: "vein-refill:" + owner + ":" + operation },
      );
      requireThat(!pi.livemode && pi.status === "requires_confirmation");
      await q(
        "insert into checkout(owner,operation,cents,automatic,pending_intent) values($1,$2,2900,true,$3)",
        [owner, operation, pi.id],
      );
      return pi.id;
    });
    if (!intent) return;
    let pi = await stripe.paymentIntents.retrieve(intent);
    if (pi.status === "requires_confirmation") {
      try {
        pi = await stripe.paymentIntents.confirm(
          intent,
          { off_session: true },
          { idempotencyKey: "confirm:" + intent },
        );
      } catch {
        pi = await stripe.paymentIntents.retrieve(intent);
      }
    }
    if (["requires_payment_method", "requires_action"].includes(pi.status))
      pi = await stripe.paymentIntents.cancel(intent);
    await this.settle(pi);
    requireThat(pi.status === "succeeded", 402);
  }
  async settle(pi: Stripe.PaymentIntent) {
    if (!pi.metadata?.vein_refill) return;
    requireThat(
      !pi.livemode &&
        isId(pi.metadata.vein_refill) &&
        typeof pi.customer === "string" &&
        pi.currency === "usd" &&
        pi.amount === 2900,
      400,
    );
    await this.db.transaction(async (q) => {
      const owner = pi.metadata.vein_owner;
      await lock(q, owner);
      const [row] = await q(
        "select c.* from checkout c join plans p using(owner) where c.owner=$1 and operation=$2 and automatic and pending_intent=$3 and customer=$4 for update",
        [owner, pi.metadata.vein_refill, pi.id, pi.customer],
      );
      requireThat(row, 503);
      if (row.intent) return;
      if (pi.status === "canceled") {
        await q("update checkout set failed=true where pending_intent=$1", [
          pi.id,
        ]);
        return;
      }
      requireThat(
        pi.status === "succeeded" && pi.amount_received === 2900 && !row.failed,
        402,
      );
      await q("update checkout set intent=$1 where pending_intent=$1", [pi.id]);
      await q("insert into billing_ledger values($1,$2,2900)", [
        "refill:" + pi.id,
        owner,
      ]);
      await q("update accounts set balance=balance+2900 where id=$1", [owner]);
    });
  }
  async portal(stripe: Stripe, owner: string) {
    const customer = await this.customer(stripe, owner);
    const { url } = await stripe.billingPortal.sessions.create({
      customer,
      return_url: home,
    });
    return { url };
  }
  async subscribe(stripe: Stripe, owner: string, b: any) {
    const { tier, cells, operation } = b;
    const total = price(tier, cells);
    requireThat(total && isId(operation), 400);
    const customer = await this.customer(stripe, owner);
    await this.db.transaction(async (q) => {
      const p = await lock(q, owner);
      requireThat(!p.subscription && p.used <= cells && !p.auto_topup);
      await spend(q, owner, total + p.spent);
      requireThat(
        (
          await q(
            `insert into subscriptions(owner,operation,tier,cells) values($1,$2,$3,$4)
 on conflict(owner,operation) do update set owner=excluded.owner where not subscriptions.closed and subscriptions.tier=$3 and subscriptions.cells=$4 returning owner`,
            [owner, operation, tier, cells],
          )
        ).length,
      );
    });
    const s = await stripe.checkout.sessions.create(
      {
        customer,
        mode: "subscription",
        payment_method_types: ["card"],
        client_reference_id: owner,
        metadata: { vein_operation: operation },
        success_url: home,
        cancel_url: home,
        line_items: [
          {
            quantity: cells,
            price_data: {
              unit_amount: total / cells,
              currency: "usd",
              recurring: { interval: "month" },
              product_data: { name: "Vein Cloud " + tier + " cell" },
            },
          },
        ],
      },
      { idempotencyKey: "vein-sub:" + owner + ":" + operation },
    );
    requireThat(s.url && !s.livemode);
    requireThat(
      (
        await this.db.query(
          "update subscriptions set session_id=$3 where owner=$1 and operation=$2 and (session_id is null or session_id=$3) returning owner",
          [owner, operation, s.id],
        )
      ).length,
    );
    return { url: s.url };
  }
  async reconcile(
    stripe: Stripe,
    session?: Stripe.Checkout.Session,
    subscription?: string,
  ) {
    await this.db.transaction(async (q) => {
      const [order] = await q(
        "select * from subscriptions where session_id=$1 or subscription=$2 for update",
        [session?.id ?? null, subscription ?? null],
      );
      requireThat(order, 503);
      if (order.closed) return;
      const [p] = await q(
        "select customer from plans where owner=$1 for update",
        [order.owner],
      );
      if (session) {
        requireThat(
          session.customer === p.customer &&
            session.client_reference_id === order.owner &&
            session.metadata?.vein_operation === order.operation,
          400,
        );
        if (session.status === "expired" && !order.subscription) {
          await q("update subscriptions set closed=true where session_id=$1", [
            session.id,
          ]);
          return;
        }
        requireThat(
          session.payment_status === "paid" &&
            session.amount_total === price(order.tier, order.cells) &&
            session.currency === "usd" &&
            typeof session.subscription === "string",
          400,
        );
        subscription = session.subscription;
      }
      requireThat(
        subscription &&
          (!order.subscription || order.subscription === subscription),
      );
      // Read current state under the order lock so delayed events cannot resurrect access.
      const sub = await stripe.subscriptions.retrieve(subscription, {
        expand: ["latest_invoice"],
      });
      requireThat(!sub.livemode && sub.customer === p.customer);
      const closed = ["canceled", "incomplete_expired"].includes(sub.status);
      const item = sub.items.data[0],
        invoice = sub.latest_invoice;
      const active =
        sub.status === "active" &&
        invoice &&
        typeof invoice !== "string" &&
        sub.items.data.length === 1 &&
        item.quantity === order.cells &&
        item.price.currency === "usd" &&
        item.price.recurring?.interval === "month" &&
        item.price.recurring.interval_count === 1 &&
        item.price.unit_amount === price(order.tier, 1);
      const paid =
        active &&
        invoice &&
        typeof invoice !== "string" &&
        invoice.status === "paid";
      const grace =
        active &&
        invoice &&
        typeof invoice !== "string" &&
        (invoice.status === "draft" || invoice.status === "open");
      await q(
        "update subscriptions set subscription=$2,closed=$3 where session_id=$1",
        [order.session_id, subscription, closed],
      );
      await q(
        "update plans set subscription=$2,tier=$3,cells=$4,paid_until=case when $6 then paid_until else to_timestamp($5) end,paid_invoice=case when $6 then paid_invoice else $7 end where owner=$1",
        [
          order.owner,
          closed ? null : subscription,
          order.tier,
          order.cells,
          paid ? item.current_period_end + 86400 : 0,
          Boolean(grace),
          paid && invoice && typeof invoice !== "string" ? invoice.id : null,
        ],
      );
    });
  }
}

// Decimal bytes, matching the customer-facing storage units.
export function snapshotLimit(
  tier: string,
  enterprise = process.env.VEIN_ENTERPRISE_IMPORT_BYTES,
) {
  switch (tier) {
    case "free":
      return 500_000_000;
    case "prepaid":
      return 5_000_000_000;
    case "pro":
      return 25_000_000_000;
    case "enterprise": {
      const bytes = Number(enterprise ?? 100_000_000_000);
      requireThat(Number.isSafeInteger(bytes) && bytes > 0, 503);
      return bytes;
    }
    default:
      throw new Response(null, { status: 403 });
  }
}
