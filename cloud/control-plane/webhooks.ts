import { audit } from "./audit";
import { Environments, decode, matches } from "./envs";
import { uuid, isId, requireThat } from "./service";
import { digest, sealEventKey } from "../route";

const providers = ["stripe", "github", "clerk", "linear", "hmac"];
function eventName(value: unknown) {
  requireThat(
    typeof value === "string" &&
      /^[a-zA-Z0-9][\w./-]{0,127}$/.test(value) &&
      !/^inngest[./]/i.test(value),
    400,
  );
  return value;
}
function recent(s: string) {
  requireThat(
    /^\d{10}$/.test(s) && Math.abs(Date.now() / 1000 - Number(s)) <= 300,
    401,
  );
}
function githubEvent(b: any) {
  if (b.zen && b.hook_id) return "ping";
  if (
    typeof b.ref === "string" &&
    typeof b.before === "string" &&
    typeof b.after === "string"
  )
    return "push";
  if (b.comment?.id) {
    const parent = b.discussion?.id
      ? "discussion"
      : b.issue?.id
        ? "issue"
        : b.pull_request?.id
          ? "pull_request_review"
          : "other";
    return parent + "_comment." + eventName(b.action);
  }
  for (const field of [
    "review",
    "pull_request",
    "issue",
    "deployment_status",
    "deployment",
    "release",
    "workflow_run",
    "check_run",
    "check_suite",
  ]) {
    if (b[field]?.id)
      return field + (b.action ? "." + eventName(b.action) : "");
  }
  return "received";
}
export function transform(
  provider: string,
  secret: string,
  raw: Uint8Array,
  h: Headers,
  custom?: string,
) {
  const get = (k: string) => h.get(k) ?? "";
  const signed = (s: string) => Buffer.concat([Buffer.from(s + "."), raw]);
  requireThat(secret.length >= 16, 401);
  switch (provider) {
    case "stripe": {
      const parts = get("stripe-signature")
        .split(",")
        .map((s) => s.trim());
      const t = parts.find((s) => s.startsWith("t="))?.slice(2) ?? "";
      recent(t);
      requireThat(
        parts.some(
          (s) => s.startsWith("v1=") && matches(signed(t), secret, s.slice(3)),
        ),
        401,
      );
      break;
    }
    case "clerk": {
      const t = get("svix-timestamp"),
        id = get("svix-id");
      recent(t);
      requireThat(
        /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) &&
          /^[\w-]{1,128}$/.test(id),
        401,
      );
      const key = Buffer.from(secret.slice(6), "base64");
      requireThat(
        key.length >= 16 &&
          get("svix-signature")
            .split(" ")
            .some(
              (s) =>
                s.startsWith("v1,") &&
                matches(
                  signed(id + "." + t),
                  key,
                  s.slice(3),
                  "sha256",
                  "base64",
                ),
            ),
        401,
      );
      break;
    }
    case "github": {
      const sig = get("x-hub-signature-256");
      requireThat(
        sig.startsWith("sha256=") && matches(raw, secret, sig.slice(7)),
        401,
      );
      break;
    }
    case "linear":
      requireThat(matches(raw, secret, get("linear-signature")), 401);
      break;
    case "hmac":
      requireThat(
        matches(raw, secret, get("x-signature-256").replace(/^sha256=/, "")),
        401,
      );
      break;
    default:
      throw new Response(null, { status: 401 });
  }
  const b = decode(raw);
  if (provider === "linear")
    requireThat(
      Number.isSafeInteger(b.webhookTimestamp) &&
        Math.abs(Date.now() - b.webhookTimestamp) <= 60000,
      401,
    );
  // Only signed fields affect dispatch. X-GitHub-Event and delivery IDs are unsigned.
  const name =
    custom ??
    (provider === "github"
      ? "github/" + githubEvent(b)
      : provider === "linear"
        ? "linear/" + eventName(b.type) + "." + eventName(b.action)
        : provider === "hmac"
          ? "webhook/received"
          : provider + "/" + eventName(b.type));
  const data =
    provider === "stripe"
      ? b.data?.object
      : provider === "github" || provider === "hmac"
        ? b
        : b.data;
  requireThat(data && typeof data === "object" && !Array.isArray(data), 400);
  return { name: eventName(name), data };
}
export class Sources {
  constructor(readonly env: Environments) {}
  async manage(owner: string, b: any, actor = "bootstrap") {
    const { db } = this.env;
    return db.transaction(async (q) => {
      const [cell] = await q(
        "select id from tenants join cell_placement on tenant=id where owner=$1 and id=$2 and reservation='captured'",
        [owner, b.id],
      );
      requireThat(cell, 404);
      await audit(
        q,
        owner,
        actor,
        "source." +
          (["list", "delete"].includes(b.action) ? b.action : "create"),
        b.id,
      );
      if (b.action === "list")
        return q(
          "select id,provider,event_name from webhook_sources where cell=$1",
          [b.id],
        );
      if (b.action === "delete") {
        requireThat(isId(b.sourceId), 400);
        await q("delete from webhook_sources where cell=$1 and id=$2", [
          b.id,
          b.sourceId,
        ]);
        return {};
      }
      requireThat(
        providers.includes(b.provider) &&
          typeof b.secret === "string" &&
          b.secret.length >= 16 &&
          b.secret.length <= 1024,
        400,
      );
      const id = uuid(),
        name = b.eventName === undefined ? null : eventName(b.eventName);
      // Reuse an owner-issued credential. Revoking that key disables all sources bound to it.
      requireThat(isId(b.keyId), 400);
      requireThat(
        (
          await q(
            `insert into webhook_sources select $1,$2,$3,$4,$5,k.id from api_keys k where k.tenant=$2 and k.id=$6 and revoked_at is null returning id`,
            [id, b.id, b.provider, this.env.seal(id, b.secret), name, b.keyId],
          )
        ).length,
        404,
      );
      return { sourceId: id, path: "/wh/" + id };
    });
  }
  async receive(id: string, req: Request) {
    requireThat(isId(id), 404);
    const [s] = await this.env.db.query(
      `select s.* from webhook_sources s join api_keys k on k.id=s.key_id and k.tenant=s.cell join cell_placement p on p.tenant=s.cell left join environments v on v.cell=s.cell where s.id=$1 and k.revoked_at is null and v.archived is null and (v.expires is null or v.expires>now())`,
      [id],
    );
    requireThat(s, 404);
    const raw = await req.bytes();
    const event = transform(
      s.provider,
      this.env.open(id, s.secret),
      raw,
      req.headers,
      s.event_name,
    );
    const body = JSON.stringify({
      ...event,
      id: await digest(id + ":" + Buffer.from(raw).toString("base64")),
    });
    requireThat(Buffer.byteLength(body) <= 96 * 1024, 413);
    const service = this.env.service;
    requireThat(!service.simulate, 503);
    const key = await sealEventKey(
      s.cell + "." + service.derive("api:" + s.key_id),
      service.signer,
    );
    const r = await this.env.send("https://api.vein.run/e/" + key, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    requireThat(r.ok, 503);
  }
}
