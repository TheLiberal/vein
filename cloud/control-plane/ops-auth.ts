import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";
import { count, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

export interface OpsAuthConfig {
  orm: NodePgDatabase<typeof schema>;
  secret: string;
  baseURL: string;
  origin: string;
  dev: boolean;
  allowlistEmails?: string;
}

export type OpsAuthCheck =
  | {
      ok: true;
      user: {
        id: string;
        email: string;
        name: string;
        twoFactorEnabled: boolean;
        passkeyCount: number;
      };
    }
  | {
      ok: false;
      status: 401 | 403;
      code: "UNAUTHENTICATED" | "FORBIDDEN" | "MFA_REQUIRED";
      user?: {
        id: string;
        email: string;
        name: string;
        twoFactorEnabled: boolean;
        passkeyCount: number;
      };
    };

export function createOpsAuth(cfg: OpsAuthConfig) {
  const rpID = cfg.dev ? "localhost" : new URL(cfg.origin).hostname;
  const allowlist = new Set(
    (cfg.allowlistEmails ?? (cfg.dev ? "admin@vein.run" : ""))
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  const auth = betterAuth({
    appName: "Vein Cloud Ops",
    baseURL: cfg.baseURL,
    basePath: "/ops/auth",
    secret: cfg.secret,
    database: drizzleAdapter(cfg.orm, {
      provider: "pg",
      schema: {
        ops_user: schema.opsUser,
        ops_session: schema.opsSession,
        ops_account: schema.opsAccount,
        ops_verification: schema.opsVerification,
        ops_two_factor: schema.opsTwoFactor,
        ops_passkey: schema.opsPasskey,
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
    user: { modelName: "ops_user" },
    session: {
      modelName: "ops_session",
      expiresIn: 60 * 60 * 12,
      updateAge: 60 * 15,
    },
    account: { modelName: "ops_account" },
    verification: { modelName: "ops_verification" },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
    },
    advanced: {
      cookiePrefix: "vein_ops",
      useSecureCookies: !cfg.dev,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: cfg.dev ? "lax" : "none",
        secure: !cfg.dev,
      },
    },
    plugins: [
      twoFactor({
        issuer: "Vein Cloud Ops",
        schema: {
          twoFactor: { modelName: "ops_two_factor" },
        },
      }),
      passkey({
        rpID,
        rpName: "Vein Cloud Ops",
        origin: cfg.dev ? "http://localhost:4317" : cfg.origin,
        schema: {
          passkey: { modelName: "ops_passkey" },
        },
      }),
    ],
  });

  async function passkeyCount(userId: string): Promise<number> {
    const [row] = await cfg.orm
      .select({ value: count() })
      .from(schema.opsPasskey)
      .where(eq(schema.opsPasskey.userId, userId));
    return Number(row?.value ?? 0);
  }

  async function verify(req: Request): Promise<OpsAuthCheck> {
    const session = await auth.api
      .getSession({ headers: req.headers })
      .catch(() => null);
    if (!session?.user) {
      return { ok: false, status: 401, code: "UNAUTHENTICATED" };
    }
    const email = session.user.email.toLowerCase();
    if (!allowlist.has(email)) {
      return { ok: false, status: 403, code: "FORBIDDEN" };
    }
    const pkCount = await passkeyCount(session.user.id);
    const twoFactorEnabled = Boolean(
      (session.user as { twoFactorEnabled?: boolean }).twoFactorEnabled,
    );
    const user = {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      twoFactorEnabled,
      passkeyCount: pkCount,
    };
    if (!twoFactorEnabled && pkCount === 0) {
      return { ok: false, status: 403, code: "MFA_REQUIRED", user };
    }
    return { ok: true, user };
  }

  async function seedLocalOperator(
    email = "admin@vein.run",
    password = "vein-ops-local-dev!",
    name = "Vein Operator",
  ) {
    const existing = await cfg.orm
      .select({ id: schema.opsUser.id })
      .from(schema.opsUser)
      .where(eq(schema.opsUser.email, email.toLowerCase()));
    if (existing.length > 0) return;
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    await cfg.orm.insert(schema.opsUser).values({
      id: userId,
      name,
      email: email.toLowerCase(),
      emailVerified: true,
      twoFactorEnabled: false,
    });
    await cfg.orm.insert(schema.opsAccount).values({
      id: accountId,
      accountId: userId,
      providerId: "credential",
      userId,
      password: passwordHash,
    });
  }

  return {
    handler: (req: Request) => auth.handler(req),
    verify,
    seedLocalOperator,
  };
}

export type OpsAuth = ReturnType<typeof createOpsAuth>;
