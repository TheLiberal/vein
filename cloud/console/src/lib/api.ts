export interface Tenant {
  id: string;
  name: string;
  host: string;
  epoch: number;
  active: boolean;
  backup_at?: string | null;
  credential_version: number;
}

export interface ApiKey {
  id: string;
  tenant: string;
  revoked_at?: string | null;
  created_at?: string | null;
}

export interface LedgerEntry {
  kind: string;
  cents: number;
  created_at: string;
}

export interface OverviewResponse {
  operations?: boolean;
  tenants: Tenant[];
  keys: ApiKey[];
  balance: number;
  ledger: LedgerEntry[];
  regions: string[];
  tier: string;
}

export interface OrgMembership {
  org: string;
  role: string;
}

export interface RunItem {
  id: string;
  functionId: string;
  env: string;
  status: string;
  createdAtMs?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  attempt: number;
  error?: unknown;
  parentRunId?: string;
  isFailureHandler?: boolean;
  childRunIds?: string[];
  stepTelemetry?: StepTelemetry[];
  steps?: Record<string, { data?: unknown; error?: unknown }>;
  output?: unknown;
  event?: EventItem;
}

export interface StepTelemetry {
  id: string;
  name?: string;
  op: string;
  attempt: number;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
}

export interface EventItem {
  id: string;
  name: string;
  env: string;
  receivedAtMs?: number;
  ts?: number;
  data?: unknown;
}

export interface FunctionItem {
  id: string;
  name: string;
  env: string;
  paused?: boolean;
  triggers: Array<{ event?: string; cron?: string }>;
  crons: Array<{ expression: string; nextFireMs?: number }>;
  concurrency?: unknown;
  throttle?: unknown;
  debounce?: unknown;
  batchEvents?: unknown;
  rateLimit?: unknown;
  retries?: unknown;
  hasOnFailure?: boolean;
}

export interface WaitDiagnosis {
  status: string;
  env: string;
  due?: number;
  paused?: boolean;
  wait?: {
    name: string;
    filter?: string;
    expiresAtMs?: number;
  };
  child?: string;
  throttleResetMs?: number;
  blocking: Array<{
    rule: string;
    key?: string | null;
    limit: number;
    holders: string[];
  }>;
}

export const isLocalMode =
  typeof window !== "undefined" &&
  (window.location.origin === "http://127.0.0.1:4317" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1");

export const CONTROL_BASE = isLocalMode ? "" : "https://vein-cloud-control.fly.dev";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function cloudApi<T = unknown>(
  path: string,
  body: Record<string, unknown> = {},
  auth: { token: string; org?: string },
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (auth.token) {
    headers.Authorization = `Bearer ${auth.token}`;
  }
  const res = await fetch(`${CONTROL_BASE}/${path}`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({ org: auth.org, ...body }),
  });

  if (!res.ok) {
    const messages: Record<number, string> = {
      401: "Check your organization token.",
      403: "Access denied. For an existing account, sign in by email before linking a provider.",
      429: "Too many attempts. Try again in ten minutes.",
      402: "Top up your balance before provisioning.",
      409: path.startsWith("tenant/")
        ? "State changed or operation unsupported for this run. Refresh and retry."
        : "That name is already in use.",
      413: "Request or result too large. Narrow the scope or reduce the payload.",
      425: "This action needs a live cell. Local demo tenants have no engine.",
    };
    throw new ApiError(
      res.status,
      messages[res.status] ?? "Could not confirm the change. Refresh and retry.",
    );
  }

  return (await res.json()) as T;
}

export async function beginOAuth(
  provider: "github" | "google",
  auth: { token: string; org?: string },
) {
  const { url, verifier } = await cloudApi<{ url: string; verifier: string }>(
    `auth/${provider}/start`,
    {},
    auth,
  );
  sessionStorage.setItem(`vein-${provider}`, verifier);
  window.location.assign(url);
}

export interface AuthCallbackResult {
  token?: string;
  org?: string;
  verifyEmail?: boolean;
  inviteCode?: string;
  magicToken?: string;
}

export async function handleAuthCallback(auth: {
  token: string;
  org?: string;
}): Promise<AuthCallbackResult | null> {
  const path = window.location.pathname;
  const code = window.location.hash.slice(1);
  const params = new URLSearchParams(window.location.search);
  if (!path.startsWith("/auth/")) return null;
  window.history.replaceState(null, "", "/");

  if (path === "/auth/invite") {
    return { inviteCode: code };
  }
  if (path === "/auth/magic") {
    return { magicToken: code };
  }
  const provider = path.match(/^\/auth\/(google|github)\/callback$/)?.[1];
  if (!provider) return null;
  const storageKey = `vein-${provider}`;
  const verifier = sessionStorage.getItem(storageKey);
  sessionStorage.removeItem(storageKey);
  if (!verifier) {
    throw new Error("Restart sign-in from this browser.");
  }
  return cloudApi<AuthCallbackResult>(
    `auth/${provider}/callback`,
    {
      state: params.get("state"),
      code: params.get("code"),
      verifier,
    },
    auth,
  );
}
