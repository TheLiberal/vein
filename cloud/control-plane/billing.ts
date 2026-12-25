import Stripe from "stripe";
import { Service, requireThat } from "./service";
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
    const url = "https://app.vein.run/";
    const session = await this.stripe.checkout.sessions.create(
      {
        mode: "payment",
        success_url: url + "#billing",
        cancel_url: url + "#billing",
        payment_method_types: ["card"],
        client_reference_id: owner,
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
    await this.service.db.query(
      "insert into checkout values($1,$2,$3) on conflict do nothing",
      [session.id, owner, cents],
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
    if (event.type !== "checkout.session.completed") return;
    const s = event.data.object;
    const [row] = await this.service.db.query(
      "select * from checkout where id=$1",
      [s.id],
    );
    requireThat(
      row &&
        s.mode === "payment" &&
        s.payment_status === "paid" &&
        s.currency === "usd" &&
        s.amount_total === row.cents &&
        row.owner === s.client_reference_id &&
        !s.livemode,
      400,
    );
    await this.service.credit(row.owner, row.cents, "stripe:" + s.id);
  }
}
