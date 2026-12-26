import { Inngest, NonRetriableError, serve } from "@vein-dev/sdk";

const VEIN_URL = process.env.VEIN_BASE_URL ?? "http://127.0.0.1:8288";
const PORT = Number(process.env.PORT ?? 4102);

export const vein = new Inngest({
  id: "human-approvals",
  baseUrl: VEIN_URL,
  isDev: true,
});

// Durable deployment / expense approval saga:
// Suspends for up to 7 days with 0 bytes of RAM using `step.waitForEvent`,
// supports mid-flight cancellation via `cancelOn`, and executes atomically on approval.
export const deployApprovalWorkflow = vein.createFunction(
  {
    id: "deploy-approval",
    name: "Production Deploy Approval",
    retries: 2,
    cancelOn: [{ event: "deploy/aborted", match: "data.deployId" }],
  },
  { event: "deploy/requested" },
  async ({ event, step }) => {
    const { deployId, service, commitSha, requester } = event.data;
    if (!deployId || !service) {
      throw new NonRetriableError("deployId and service are required");
    }

    await step.run("notify-approvers", async () => ({
      notified: true,
      channel: "#prod-deploys",
      message: `${requester} requested deploy of ${service}@${commitSha} (${deployId})`,
    }));

    const decision = await step.waitForEvent("wait-for-decision", {
      event: "deploy/decided",
      timeout: "7d",
      if: "event.data.deployId == async.data.deployId",
    });

    if (!decision) {
      return { deployId, status: "expired", reason: "No approver responded within 7 days" };
    }

    if (!decision.data.approved) {
      return { deployId, status: "rejected", reviewer: decision.data.reviewer };
    }

    const deployed = await step.run("execute-rollout", async () => ({
      deployId,
      service,
      commitSha,
      approvedBy: decision.data.reviewer,
      rolledOutAt: new Date().toISOString(),
    }));

    return { status: "deployed", ...deployed };
  }
);

const handler = serve({
  client: vein,
  functions: [deployApprovalWorkflow],
});

Bun.serve({
  port: PORT,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/inngest") return handler.fetch(req);
    return Response.json({
      example: "human-in-the-loop-approvals",
      serve: "/api/inngest",
    });
  },
});

console.log(`[human-approvals] listening on http://127.0.0.1:${PORT}/api/inngest`);
