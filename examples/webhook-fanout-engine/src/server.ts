import { Inngest, serve } from "@vein-dev/sdk";

const VEIN_URL = process.env.VEIN_BASE_URL ?? "http://127.0.0.1:8288";
const PORT = Number(process.env.PORT ?? 4103);

export const vein = new Inngest({
  id: "webhook-fanout",
  baseUrl: VEIN_URL,
  isDev: true,
});

// High-throughput multi-tenant webhook processor:
// - Deduplicates provider retries via `idempotency`
// - Coalesces bursty entity updates via `debounce`
// - Enforces strict per-tenant `concurrency` so noisy tenants never starve others
export const syncTenantBilling = vein.createFunction(
  {
    id: "sync-tenant-billing",
    name: "Sync Tenant Billing State",
    retries: 4,
    debounce: { key: "event.data.tenantId", period: "5s", timeout: "30s" },
    concurrency: [{ limit: 2, key: "event.data.tenantId" }],
  },
  { event: "stripe/subscription.updated" },
  async ({ event, step }) => {
    const snapshot = await step.run("fetch-stripe-state", async () => ({
      tenantId: event.data.tenantId,
      plan: event.data.plan ?? "pro",
      seats: event.data.seats ?? 5,
    }));

    await step.run("persist-entitlements", async () => ({
      persisted: true,
      tenantId: snapshot.tenantId,
      syncedAt: new Date().toISOString(),
    }));

    return { synced: true, ...snapshot };
  }
);

export const processIdempotentInvoice = vein.createFunction(
  {
    id: "process-invoice-paid",
    name: "Process Paid Invoice (Idempotent)",
    retries: 3,
    idempotency: "event.data.invoiceId",
  },
  { event: "stripe/invoice.paid" },
  async ({ event, step }) => {
    const receipt = await step.run("generate-receipt", async () => ({
      invoiceId: event.data.invoiceId,
      amountCents: event.data.amountCents,
      receiptUrl: `https://billing.example.com/receipts/${event.data.invoiceId}`,
    }));

    await step.run("email-customer", async () => ({
      sent: true,
      to: event.data.email,
      receiptUrl: receipt.receiptUrl,
    }));

    return receipt;
  }
);

const handler = serve({
  client: vein,
  functions: [syncTenantBilling, processIdempotentInvoice],
});

Bun.serve({
  port: PORT,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/inngest") return handler.fetch(req);
    return Response.json({
      example: "webhook-fanout-engine",
      serve: "/api/inngest",
    });
  },
});

console.log(`[webhook-fanout] listening on http://127.0.0.1:${PORT}/api/inngest`);
