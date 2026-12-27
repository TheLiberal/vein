import { render } from "@react-email/render";
import { Resend } from "resend";
import { MagicLinkEmail } from "./emails/magic-link.tsx";
import { TeamInviteEmail } from "./emails/team-invite.tsx";

const DEFAULT_FROM = "Vein Cloud <auth@vein.run>";

export interface MailConfig {
  resendApiKey?: string;
  from?: string;
  webhookUrl?: string;
  webhookToken?: string;
  dev?: boolean;
}

export function createMailer(cfg: MailConfig) {
  const resend = cfg.resendApiKey ? new Resend(cfg.resendApiKey) : null;
  const from = cfg.from ?? DEFAULT_FROM;

  async function sendMagicLink(to: string, url: string) {
    if (resend) {
      const html = await render(MagicLinkEmail({ url, email: to }));
      const { error } = await resend.emails.send({
        from,
        to,
        subject: "Sign in to Vein Cloud",
        html,
      });
      if (error) throw new Error(`Resend failed: ${error.message}`);
      return;
    }
    if (cfg.webhookUrl && cfg.webhookToken) {
      const res = await fetch(cfg.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.webhookToken}`,
        },
        body: JSON.stringify({ to, kind: "magic", link: url }),
      });
      if (!res.ok) throw new Error("Mail relay rejected request");
      return;
    }
    if (cfg.dev) {
      console.log(`[mail:dev] magic link for ${to}: ${url}`);
    }
  }

  async function sendTeamInvite(
    to: string,
    url: string,
    organizationName: string,
    role: string,
  ) {
    if (resend) {
      const html = await render(
        TeamInviteEmail({ url, organizationName, role }),
      );
      const { error } = await resend.emails.send({
        from,
        to,
        subject: `You're invited to ${organizationName} on Vein Cloud`,
        html,
      });
      if (error) throw new Error(`Resend failed: ${error.message}`);
      return;
    }
    if (cfg.webhookUrl && cfg.webhookToken) {
      const res = await fetch(cfg.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.webhookToken}`,
        },
        body: JSON.stringify({ to, kind: "invite", link: url }),
      });
      if (!res.ok) throw new Error("Mail relay rejected request");
      return;
    }
    if (cfg.dev) {
      console.log(
        `[mail:dev] invite for ${to} to ${organizationName} (${role}): ${url}`,
      );
    }
  }

  return { sendMagicLink, sendTeamInvite };
}

export type Mailer = ReturnType<typeof createMailer>;
