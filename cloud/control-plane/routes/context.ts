import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { digest } from "../../route";
import type { Alerts } from "../alerts";
import type { Auth } from "../auth";
import type { Billing } from "../billing";
import type { CustomerAuth } from "../customer-auth";
import type { DB } from "../db";
import type { Environments } from "../envs";
import type { Ops } from "../ops";
import type { Plans } from "../plans";
import type { Quorum } from "../quorum";
import type { Service } from "../service";
import type { Teams } from "../teams";
import type { Sources } from "../webhooks";

export interface AppEnv {
  Bindings: { ip?: string };
  Variables: {
    token: string;
    tokenHash: string;
    owner: string;
    actor: string;
    body: Record<string, any>;
  };
}

export interface ControlPlaneDeps {
  dev: boolean;
  db: DB;
  quorum?: Quorum;
  service: Service;
  auth: Auth;
  customerAuth?: CustomerAuth;
  teams: Teams;
  plans: Plans;
  alerts: Alerts;
  environments: Environments;
  sources: Sources;
  ops: Ops;
  billing: () => Promise<Billing>;
  invalidate: (tenant: string, version: number) => Promise<void>;
  machines: Map<string, string>;
  exporters: Map<string, string>;
  edge: string;
  mirrorToken: string;
  watermarkToken: string;
  retirementToken: string;
  operator: string;
}

export function fail(status: ContentfulStatusCode, message?: string): never {
  throw new HTTPException(status, message ? { message } : undefined);
}

export function assertThat(
  condition: unknown,
  status: ContentfulStatusCode = 409,
): asserts condition {
  if (!condition) fail(status);
}

export function extractBearer(c: Context<AppEnv>): string {
  const bearer = c.req.header("authorization") ?? "";
  return bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
}

export const jsonGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  assertThat(c.req.header("content-type") === "application/json", 415);
  const token = extractBearer(c);
  const body = await c.req.json().catch(() => null);
  assertThat(body && typeof body === "object", 400);
  c.set("token", token);
  c.set("tokenHash", await digest(token));
  c.set("body", body as Record<string, any>);
  await next();
};

export function orgAuthGuard(
  deps: ControlPlaneDeps,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = c.get("token");
    const body = c.get("body");

    // 1. Prefer Better Auth HttpOnly cookie session when no bearer token is sent
    if (!token && deps.customerAuth) {
      const ba = await deps.customerAuth.sessionFromRequest(c.req.raw);
      if (ba) {
        c.set("owner", body?.org ?? ba.org);
        c.set("actor", `ba:${ba.email}`);
        await next();
        return;
      }
    }

    // 2. Fallback to bearer / scoped API key / local dev studio token
    assertThat(deps.dev || token.length >= 32, 401);
    const { org: owner, actor } = await deps.teams.authorize(
      deps.db.query,
      c.req.path,
      token,
      body?.org,
      c.env?.ip,
    );
    c.set("owner", owner);
    c.set("actor", actor);
    await next();
  };
}
