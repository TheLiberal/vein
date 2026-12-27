import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";
import { and, count, desc, eq, gt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Mailer } from "./mail";
import * as schema from "./schema";

export type OpsRole = "member" | "admin" | "superadmin";

export interface OpsUserInfo {
  id: string;
  email: string;
  name: string;
  role: OpsRole;
  disabled: boolean;
  twoFactorEnabled: boolean;
  passkeyCount: number;
  createdAt?: string;
}

export interface OpsAuthConfig {
  orm: NodePgDatabase<typeof schema>;
  mailer: Mailer;
  secret: string;
  baseURL: string;
  origin: string;
  dev: boolean;
}

export type OpsAuthCheck =
  | { ok: true; user: OpsUserInfo }
  | {
      ok: false;
      status: 401 | 403;
      code: "UNAUTHENTICATED" | "DISABLED" | "MFA_REQUIRED";
      user?: OpsUserInfo;
    };

export function createOpsAuth(cfg: OpsAuthConfig) {
  const rpID = cfg.dev ? "localhost" : new URL(cfg.origin).hostname;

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
    user: {
      modelName: "ops_user",
      additionalFields: {
        role: { type: "string", defaultValue: "member" },
        disabled: { type: "boolean", defaultValue: false },
      },
    },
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
    const [dbUser] = await cfg.orm
      .select()
      .from(schema.opsUser)
      .where(eq(schema.opsUser.id, session.user.id));
    if (!dbUser || dbUser.disabled) {
      return { ok: false, status: 403, code: "DISABLED" };
    }
    const pkCount = await passkeyCount(dbUser.id);
    const user: OpsUserInfo = {
      id: dbUser.id,
      email: dbUser.email,
      name: dbUser.name,
      role: (dbUser.role as OpsRole) ?? "member",
      disabled: dbUser.disabled,
      twoFactorEnabled: dbUser.twoFactorEnabled,
      passkeyCount: pkCount,
      createdAt: dbUser.createdAt.toISOString(),
    };
    if (!user.twoFactorEnabled && pkCount === 0) {
      return { ok: false, status: 403, code: "MFA_REQUIRED", user };
    }
    return { ok: true, user };
  }

  async function listUsers() {
    const users = await cfg.orm
      .select()
      .from(schema.opsUser)
      .orderBy(desc(schema.opsUser.createdAt));
    const pkRows = await cfg.orm
      .select({ userId: schema.opsPasskey.userId, value: count() })
      .from(schema.opsPasskey)
      .groupBy(schema.opsPasskey.userId);
    const pkMap = new Map(pkRows.map((r) => [r.userId, Number(r.value)]));
    const invites = await cfg.orm
      .select()
      .from(schema.opsInvite)
      .where(gt(schema.opsInvite.expiresAt, new Date()))
      .orderBy(desc(schema.opsInvite.createdAt));

    return {
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role as OpsRole,
        disabled: u.disabled,
        twoFactorEnabled: u.twoFactorEnabled,
        passkeyCount: pkMap.get(u.id) ?? 0,
        createdAt: u.createdAt.toISOString(),
      })),
      invites: invites.map((i) => ({
        token: i.token,
        email: i.email,
        role: i.role as OpsRole,
        expiresAt: i.expiresAt.toISOString(),
        createdAt: i.createdAt.toISOString(),
      })),
    };
  }

  async function inviteUser(actor: OpsUserInfo, email: string, role: OpsRole) {
    if (actor.role === "member") throw new Error("Insufficient permissions");
    if (actor.role === "admin" && role !== "member") {
      throw new Error("Only superadmins can invite admins or superadmins");
    }
    const cleanEmail = email.trim().toLowerCase();
    const existing = await cfg.orm
      .select({ id: schema.opsUser.id })
      .from(schema.opsUser)
      .where(eq(schema.opsUser.email, cleanEmail));
    if (existing.length > 0) {
      throw new Error("An operator with that email already exists");
    }

    const token = crypto.randomUUID().replaceAll("-", "");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await cfg.orm
      .insert(schema.opsInvite)
      .values({
        token,
        email: cleanEmail,
        role,
        invitedBy: actor.id,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: schema.opsInvite.email,
        set: { token, role, invitedBy: actor.id, expiresAt },
      });

    const inviteOrigin = cfg.dev ? "http://localhost:4317" : cfg.origin;
    const inviteUrl = `${inviteOrigin}/ops?invite=${token}`;
    await cfg.mailer.sendTeamInvite(
      cleanEmail,
      inviteUrl,
      "Vein Cloud Operations",
      role,
    );
    return { token, email: cleanEmail, role, inviteUrl };
  }

  async function revokeInvite(actor: OpsUserInfo, token: string) {
    if (actor.role === "member") throw new Error("Insufficient permissions");
    await cfg.orm
      .delete(schema.opsInvite)
      .where(eq(schema.opsInvite.token, token));
    return { ok: true };
  }

  async function acceptInvite(token: string, name: string, password: string) {
    if (!token || !name.trim() || password.length < 12) {
      throw new Error("Name and a password of at least 12 characters are required");
    }
    const [inv] = await cfg.orm
      .select()
      .from(schema.opsInvite)
      .where(
        and(
          eq(schema.opsInvite.token, token),
          gt(schema.opsInvite.expiresAt, new Date()),
        ),
      );
    if (!inv) throw new Error("Invitation is invalid or has expired");

    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);

    await cfg.orm.insert(schema.opsUser).values({
      id: userId,
      name: name.trim(),
      email: inv.email,
      emailVerified: true,
      twoFactorEnabled: false,
      role: inv.role,
      disabled: false,
    });
    await cfg.orm.insert(schema.opsAccount).values({
      id: accountId,
      accountId: userId,
      providerId: "credential",
      userId,
      password: passwordHash,
    });
    await cfg.orm
      .delete(schema.opsInvite)
      .where(eq(schema.opsInvite.token, token));
    return { email: inv.email, role: inv.role as OpsRole };
  }

  async function countActiveSuperadmins(): Promise<number> {
    const [row] = await cfg.orm
      .select({ value: count() })
      .from(schema.opsUser)
      .where(
        and(
          eq(schema.opsUser.role, "superadmin"),
          eq(schema.opsUser.disabled, false),
        ),
      );
    return Number(row?.value ?? 0);
  }

  async function updateUser(
    actor: OpsUserInfo,
    targetId: string,
    patch: { role?: OpsRole; disabled?: boolean },
  ) {
    if (actor.role === "member") throw new Error("Insufficient permissions");
    const [target] = await cfg.orm
      .select()
      .from(schema.opsUser)
      .where(eq(schema.opsUser.id, targetId));
    if (!target) throw new Error("User not found");

    if (actor.role === "admin") {
      if (target.role !== "member" || (patch.role && patch.role !== "member")) {
        throw new Error("Only superadmins can modify admins or superadmins");
      }
    }

    const willDemoteOrDisableSuperadmin =
      target.role === "superadmin" &&
      !target.disabled &&
      ((patch.role && patch.role !== "superadmin") || patch.disabled === true);
    if (willDemoteOrDisableSuperadmin && (await countActiveSuperadmins()) <= 1) {
      throw new Error("Cannot demote or disable the last active superadmin");
    }

    await cfg.orm
      .update(schema.opsUser)
      .set({
        ...(patch.role ? { role: patch.role } : {}),
        ...(typeof patch.disabled === "boolean"
          ? { disabled: patch.disabled }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.opsUser.id, targetId));

    if (patch.disabled === true) {
      await cfg.orm
        .delete(schema.opsSession)
        .where(eq(schema.opsSession.userId, targetId));
    }
    return { ok: true };
  }

  async function removeUser(actor: OpsUserInfo, targetId: string) {
    if (actor.role !== "superadmin") {
      throw new Error("Only superadmins can remove operators");
    }
    if (actor.id === targetId) {
      throw new Error("You cannot remove your own account");
    }
    const [target] = await cfg.orm
      .select()
      .from(schema.opsUser)
      .where(eq(schema.opsUser.id, targetId));
    if (!target) throw new Error("User not found");
    if (
      target.role === "superadmin" &&
      !target.disabled &&
      (await countActiveSuperadmins()) <= 1
    ) {
      throw new Error("Cannot remove the last active superadmin");
    }
    await cfg.orm.delete(schema.opsUser).where(eq(schema.opsUser.id, targetId));
    return { ok: true };
  }

  async function seedLocalOperator(
    email = "admin@vein.run",
    password = "vein-ops-local-dev!",
    name = "Blaise (Superadmin)",
  ) {
    const existing = await cfg.orm
      .select({ id: schema.opsUser.id, role: schema.opsUser.role })
      .from(schema.opsUser)
      .where(eq(schema.opsUser.email, email.toLowerCase()));
    if (existing.length > 0) {
      if (existing[0].role !== "superadmin") {
        await cfg.orm
          .update(schema.opsUser)
          .set({ role: "superadmin", disabled: false })
          .where(eq(schema.opsUser.id, existing[0].id));
      }
      return;
    }
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    await cfg.orm.insert(schema.opsUser).values({
      id: userId,
      name,
      email: email.toLowerCase(),
      emailVerified: true,
      twoFactorEnabled: false,
      role: "superadmin",
      disabled: false,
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
    listUsers,
    inviteUser,
    revokeInvite,
    acceptInvite,
    updateUser,
    removeUser,
    seedLocalOperator,
  };
}

export type OpsAuth = ReturnType<typeof createOpsAuth>;
