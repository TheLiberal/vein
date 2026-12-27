import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink, organization } from "better-auth/plugins";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Mailer } from "./mail";
import * as schema from "./schema";

export interface CustomerAuthConfig {
  orm: NodePgDatabase<typeof schema>;
  mailer: Mailer;
  secret: string;
  baseURL: string;
  origin: string;
  dev: boolean;
  github?: { clientId: string; clientSecret: string };
  google?: { clientId: string; clientSecret: string };
}

export function createCustomerAuth(cfg: CustomerAuthConfig) {
  const rpID = cfg.dev ? "localhost" : new URL(cfg.origin).hostname;

  const auth = betterAuth({
    appName: "Vein Cloud",
    baseURL: cfg.baseURL,
    basePath: "/api/auth",
    secret: cfg.secret,
    database: drizzleAdapter(cfg.orm, {
      provider: "pg",
      schema: {
        ba_user: schema.baUser,
        ba_session: schema.baSession,
        ba_account: schema.baAccount,
        ba_verification: schema.baVerification,
        ba_passkey: schema.baPasskey,
        ba_organization: schema.baOrganization,
        ba_member: schema.baMember,
        ba_invitation: schema.baInvitation,
      },
    }),
    trustedOrigins: cfg.dev
      ? [
          cfg.origin,
          "http://localhost:4317",
          "http://127.0.0.1:4317",
          "http://localhost:5173",
        ]
      : [cfg.origin],
    user: { modelName: "ba_user" },
    session: {
      modelName: "ba_session",
      expiresIn: 60 * 60 * 12,
      updateAge: 60 * 15,
    },
    account: { modelName: "ba_account" },
    verification: { modelName: "ba_verification" },
    socialProviders: {
      ...(cfg.github ? { github: cfg.github } : {}),
      ...(cfg.google ? { google: cfg.google } : {}),
    },
    advanced: {
      cookiePrefix: "vein_cloud",
      useSecureCookies: !cfg.dev,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: cfg.dev ? "lax" : "none",
        secure: !cfg.dev,
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // Provision a matching personal catalog account for Vein cells/billing
            await cfg.orm
              .insert(schema.accounts)
              .values({ id: user.id, balance: 0 })
              .onConflictDoNothing();
          },
        },
      },
    },
    plugins: [
      magicLink({
        expiresIn: 60 * 10,
        sendMagicLink: async ({ email, url }) => {
          await cfg.mailer.sendMagicLink(email, url);
        },
      }),
      passkey({
        rpID,
        rpName: "Vein Cloud",
        origin: cfg.dev ? "http://localhost:4317" : cfg.origin,
        schema: {
          passkey: { modelName: "ba_passkey" },
        },
      }),
      organization({
        schema: {
          organization: { modelName: "ba_organization" },
          member: { modelName: "ba_member" },
          invitation: { modelName: "ba_invitation" },
        },
        sendInvitationEmail: async ({ email, organization: org, role, id }) => {
          const inviteUrl = `${cfg.origin}/auth/invite#${id}`;
          await cfg.mailer.sendTeamInvite(email, inviteUrl, org.name, role);
        },
      }),
    ],
  });

  async function sessionFromRequest(req: Request) {
    const s = await auth.api
      .getSession({ headers: req.headers })
      .catch(() => null);
    if (!s?.user) return null;
    const activeOrg = (s.session as { activeOrganizationId?: string | null })
      .activeOrganizationId;
    return {
      userId: s.user.id,
      email: s.user.email,
      org: activeOrg ?? s.user.id,
    };
  }

  return {
    handler: (req: Request) => auth.handler(req),
    sessionFromRequest,
  };
}

export type CustomerAuth = ReturnType<typeof createCustomerAuth>;
