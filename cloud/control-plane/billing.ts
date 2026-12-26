import { Plans } from "./plans";
import Stripe from "stripe";
import { Service, requireThat, isId } from "./service";
export const sandbox = "acct_1UpTw1EZjd1wk0xc";
export class Billing {
  constructor(
    readonly service: Service,
    readonly stripe: Stripe,
    readonly webhook: string,
  ) {}
  static async connect(service: Service, key: string, webhook: string) {
    requireThat(
      key?.startsWith("sk_test_") && webhook?.startsWith("whsec_"),
      503,
    );
    const stripe = new Stripe(key);
    requireThat((await stripe.accounts.retrieve()).id === sandbox, 503);
    return new Billing(service, stripe, webhook);
  }
  async create(owner: string, cents: number, operation: string) {
    requireThat(isId(operation), 400);
    const [order] = await this.service.db.query(
      "insert into checkout(owner,operation,cents) values($1,$2,$3) on conflict(owner,operation) do update set owner=excluded.owner returning cents,id,automatic",
      [owner, operation, cents],
    );
    requireThat(!order.automatic && order.cents === cents);
    const url = "https://app.vein.run/";
    const session = await this.stripe.checkout.sessions.create(
      {
        mode: "payment",
        success_url: url + "#billing",
        cancel_url: url + "#billing",
        payment_method_types: ["card"],
        client_reference_id: owner,
        metadata: { vein_operation: operation },
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: cents,
              product_data: { name: "Vein Cloud prepaid credit" },
            },
          },
        ],
      },
      { idempotencyKey: "vein-cloud:" + owner + ":" + operation },
    );
    requireThat(!session.livemode && session.url);
    requireThat(
      (
        await this.service.db.query(
          "update checkout set id=$1 where owner=$2 and operation=$3 and (id is null or id=$1) returning id",
          [session.id, owner, operation],
        )
      ).length,
    );
    return { url: session.url };
  }
  async fulfill(raw: string, sig: string) {
    let event;
    try {
      event = await this.stripe.webhooks.constructEventAsync(
        raw,
        sig,
        this.webhook,
      );
    } catch {
      throw new Response(null, { status: 400 });
    }
    requireThat(
      !event.livemode && (!event.account || event.account === sandbox),
      400,
    );
    const plans = new Plans(this.service.db);
    if (
      event.type === "payment_intent.succeeded" ||
      event.type === "payment_intent.canceled"
    )
      return plans.settle(event.data.object);
    if (
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted"
    )
      return plans.reconcile(this.stripe, undefined, event.data.object.id);
    if (
      event.type === "invoice.paid" ||
      event.type === "invoice.payment_failed"
    ) {
      const sub = event.data.object.parent?.subscription_details?.subscription;
      if (typeof sub === "string")
        await plans.reconcile(this.stripe, undefined, sub);
      return;
    }
    if (
      event.type === "checkout.session.expired" ||
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object;
      if (session.mode === "subscription")
        return plans.reconcile(this.stripe, session);
    }
    if (
      event.type === "charge.refunded" ||
      event.type === "charge.dispute.created" ||
      event.type === "charge.dispute.funds_withdrawn" ||
      event.type === "charge.dispute.closed"
    ) {
      const charge = event.data.object;
      // Inquiries have not withdrawn funds. They can later escalate to disputes.
      if (
        event.type !== "charge.refunded" &&
        charge.status?.startsWith("warning_")
      )
        return;
      const intent = charge.payment_intent;
      requireThat(typeof intent === "string" && charge.currency === "usd", 400);
      if (
        !(
          await this.service.db.query(
            "select 1 from checkout where intent=$1",
            [intent],
          )
        ).length
      ) {
        const payments = await this.stripe.invoicePayments.list({
          payment: { type: "payment_intent", payment_intent: intent },
          expand: ["data.invoice"],
        });
        const invoice = payments.data[0]?.invoice;
        requireThat(
          invoice &&
            typeof invoice !== "string" &&
            "parent" in invoice &&
            invoice.parent?.subscription_details?.subscription,
          503,
        );
        if (event.type === "charge.refunded" && !event.data.object.refunded)
          return;
        const closed = event.type === "charge.dispute.closed";
        const refunded = event.type === "charge.refunded";
        await this.service.db.query(
          `insert into invoice_adjustments values($1,$2,$3,$4,$5)
 on conflict(invoice,intent) do update set refunded=invoice_adjustments.refunded or excluded.refunded,
 disputed=case when invoice_adjustments.resolved or excluded.refunded then invoice_adjustments.disputed else excluded.disputed end,resolved=invoice_adjustments.resolved or excluded.resolved`,
          [
            invoice.id,
            intent,
            refunded,
            !refunded && (!closed || charge.status !== "won"),
            closed,
          ],
        );
        return;
      }
      await this.service.db.transaction(async (q) => {
        const [row] = await q(
          "select * from checkout where intent=$1 for update",
          [intent],
        );
        requireThat(row, 503);
        const refunded =
          "amount_refunded" in charge
            ? Math.max(row.refunded, charge.amount_refunded)
            : row.refunded;
        const closed = row.closed || event.type === "charge.dispute.closed";
        const disputed =
          event.type === "charge.dispute.closed" &&
          "status" in charge &&
          charge.status === "won"
            ? 0
            : (event.type === "charge.dispute.created" ||
                  event.type === "charge.dispute.funds_withdrawn") &&
                !row.closed
              ? charge.amount
              : event.type === "charge.dispute.closed"
                ? charge.amount
                : row.disputed;
        const delta =
          Math.min(row.cents, row.refunded + row.disputed) -
          Math.min(row.cents, refunded + disputed);
        await q(
          "update checkout set refunded=$2,disputed=$3,closed=$4 where intent=$1",
          [intent, refunded, disputed, closed],
        );
        if (!delta) return;
        await q("insert into billing_ledger values($1,$2,$3)", [
          "adjust:" + event.id,
          row.owner,
          delta,
        ]);
        await q("update accounts set balance=balance+$1 where id=$2", [
          delta,
          row.owner,
        ]);
      });
      return;
    }
    if (
      event.type !== "checkout.session.completed" &&
      event.type !== "checkout.session.async_payment_succeeded"
    )
      return;
    const s = event.data.object;
    if (s.payment_status !== "paid") return;
    const operation = s.metadata?.vein_operation;
    requireThat(
      operation &&
        isId(operation) &&
        s.mode === "payment" &&
        s.currency === "usd" &&
        !s.livemode &&
        typeof s.payment_intent === "string",
      400,
    );
    await this.service.db.transaction(async (q) => {
      const [row] = await q(
        "update checkout set id=$1,intent=$2 where owner=$3 and operation=$4 and cents=$5 and not automatic and (id is null or id=$1) and (intent is null or intent=$2) returning owner,cents",
        [
          s.id,
          s.payment_intent,
          s.client_reference_id,
          operation,
          s.amount_total,
        ],
      );
      requireThat(row, 400);
      const posted = await q(
        "insert into billing_ledger values($1,$2,$3) on conflict do nothing returning reference",
        ["stripe:" + s.id, row.owner, row.cents],
      );
      if (posted.length)
        await q("update accounts set balance=balance+$2 where id=$1", [
          row.owner,
          row.cents,
        ]);
    });
  }
}
