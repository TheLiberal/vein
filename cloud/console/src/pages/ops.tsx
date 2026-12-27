import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ChevronRight,
  Database,
  Fingerprint,
  KeyRound,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
} from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ApiError, CONTROL_BASE, isLocalMode } from "@/lib/api";
import { opsAuthClient } from "@/lib/ops-auth-client";
import { OpsUsersPanel, type OpsRole } from "@/pages/ops-users";
import type {
  LogLine,
  Overview,
  Pool,
  Runtime,
} from "../../../control-plane/ops-types";

interface OpsMe {
  authenticated: boolean;
  mfaRequired: boolean;
  user?: {
    id: string;
    email: string;
    name: string;
    role: OpsRole;
    twoFactorEnabled: boolean;
    passkeyCount: number;
  };
}

const date = (t?: string | number | null) =>
  t ? new Date(t).toLocaleString() : "—";
const duration = (n?: number | null) =>
  n == null
    ? "—"
    : n < 60
      ? Math.floor(n) + "s"
      : n < 3600
        ? Math.floor(n / 60) + "m"
        : n < 86400
          ? Math.floor(n / 3600) + "h"
          : Math.floor(n / 86400) + "d";
const bytes = (n?: number | null) =>
  n == null
    ? "—"
    : n < 1048576
      ? Math.round(n / 1024) + " KiB"
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + " MiB"
        : (n / 1073741824).toFixed(1) + " GiB";
const options = (values: string[]) =>
  values.map((value) => ({ value, label: value }));

async function readOps<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(CONTROL_BASE + "/ops/" + path, {
    credentials: "include",
    redirect: "error",
    cache: "no-store",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new ApiError(
      res.status,
      res.status === 503 ? "Operator service unavailable." : "Access denied.",
    );
  }
  return res.json();
}

export default function Operations() {
  const queryClient = useQueryClient();
  const [mfaDialogOpen, setMfaDialogOpen] = useState(false);
  const [inviteToken, setInviteToken] = useState<string | null>(() =>
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("invite")
      : null,
  );
  const [opsTab, setOpsTab] = useState<"fleet" | "users">("fleet");

  const meQuery = useQuery<OpsMe>({
    queryKey: ["ops-me"],
    queryFn: async () => {
      const res = await fetch(CONTROL_BASE + "/ops/me", {
        credentials: "include",
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) {
        return { authenticated: false, mfaRequired: false };
      }
      if (!res.ok) throw new ApiError(res.status, "Operator auth unavailable.");
      return res.json();
    },
    retry: false,
  });

  const me = meQuery.data;

  async function refreshSession() {
    await queryClient.invalidateQueries({ queryKey: ["ops-me"] });
  }

  async function signOut() {
    await opsAuthClient.signOut();
    queryClient.removeQueries({ queryKey: ["fleet"] });
    queryClient.removeQueries({ queryKey: ["logs"] });
    await refreshSession();
    toast.info("Signed out of internal operations.");
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Sticky tactile header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1520px] items-center justify-between gap-4 px-4 sm:px-8">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_2px_8px_-2px_rgba(225,29,72,0.4)]">
              <img src="/favicon.svg" alt="" className="size-4.5" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-foreground">
              Vein{" "}
              <span className="font-normal text-muted-foreground">Cloud</span>
            </span>
          </div>

          {me?.authenticated && !me.mfaRequired && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => setMfaDialogOpen(true)}
            >
              <Fingerprint className="size-3.5 text-primary" />
              MFA &amp; Passkeys
            </Button>
          )}
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1520px] flex-1 space-y-6 px-4 py-6 sm:px-8 sm:py-8">
        {inviteToken ? (
          <AcceptInviteView
            token={inviteToken}
            onAccepted={async () => {
              window.history.replaceState(null, "", "/ops");
              setInviteToken(null);
              await refreshSession();
            }}
          />
        ) : meQuery.isLoading ? (
          <div className="py-20 text-center text-sm text-muted-foreground">
            Verifying operator session…
          </div>
        ) : !me?.authenticated ? (
          <OperatorSignIn onAuthenticated={refreshSession} />
        ) : me.mfaRequired && me.user ? (
          <MandatoryMfaSetup
            user={me.user}
            onCompleted={refreshSession}
            onSignOut={signOut}
          />
        ) : me.user && (me.user.role === "admin" || me.user.role === "superadmin") ? (
          <Tabs
            value={opsTab}
            onValueChange={(v) => setOpsTab(v as "fleet" | "users")}
          >
            <TabsList>
              <TabsTrigger value="fleet">Fleet</TabsTrigger>
              <TabsTrigger value="users">Users</TabsTrigger>
            </TabsList>
            <TabsContent value="fleet" className="space-y-6">
              <Dashboard
                userEmail={me.user.email}
                signOut={signOut}
                onUnauthorized={refreshSession}
              />
            </TabsContent>
            <TabsContent value="users">
              <OpsUsersPanel
                currentUserId={me.user.id}
                currentRole={me.user.role}
              />
            </TabsContent>
          </Tabs>
        ) : (
          <Dashboard
            userEmail={me.user?.email}
            signOut={signOut}
            onUnauthorized={refreshSession}
          />
        )}
      </main>

      {me?.user && (
        <Dialog open={mfaDialogOpen} onOpenChange={setMfaDialogOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Operator MFA &amp; Passkeys</DialogTitle>
              <DialogDescription>
                Signed in as <code>{me.user.email}</code> ·{" "}
                {me.user.passkeyCount} passkey
                {me.user.passkeyCount === 1 ? "" : "s"} ·{" "}
                {me.user.twoFactorEnabled ? "TOTP enabled" : "TOTP not set"}
              </DialogDescription>
            </DialogHeader>
            <MfaEnrollmentControls
              onEnrolled={async () => {
                await refreshSession();
                setMfaDialogOpen(false);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function AcceptInviteView({
  token,
  onAccepted,
}: {
  token: string;
  onAccepted: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch(`${CONTROL_BASE}/ops/users/invite/accept`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, name: name.trim(), password }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        email?: string;
        error?: string;
      };
      if (!res.ok || !data.email) {
        setError(data.error ?? "Invalid or expired invitation.");
        return;
      }
      const signIn = await opsAuthClient.signIn.email({
        email: data.email,
        password,
      });
      if (signIn.error) {
        setError(signIn.error.message ?? "Account created — please sign in.");
        return;
      }
      toast.success("Account activated. Complete MFA setup to continue.");
      await onAccepted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not accept invite.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto mt-[8vh] max-w-md space-y-6">
      <div className="flex flex-col items-center text-center gap-3">
        <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_6px_20px_-4px_rgba(225,29,72,0.45)]">
          <ShieldCheck className="size-6 text-rose-300" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Accept operator invite
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Set your name and password, then enroll a Passkey or TOTP
            authenticator.
          </p>
        </div>
      </div>

      <Card className="p-6 space-y-4">
        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            {error}
          </div>
        )}
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="inv-name">Full name</Label>
            <Input
              id="inv-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Alex Rivera"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="inv-pass">Password (min 12 chars)</Label>
            <Input
              id="inv-pass"
              type="password"
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <Button type="submit" className="w-full" disabled={busy}>
            Create account &amp; continue
            <ChevronRight className="size-4" />
          </Button>
        </form>
      </Card>
    </div>
  );
}

function OperatorSignIn({
  onAuthenticated,
}: {
  onAuthenticated: () => Promise<void>;
}) {
  const [email, setEmail] = useState(isLocalMode ? "admin@vein.run" : "");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [needsTotp, setNeedsTotp] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onPasswordSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.signIn.email({
        email: email.trim(),
        password,
      });
      if (res.error) {
        setError(res.error.message ?? "Invalid operator credentials.");
        return;
      }
      if ((res.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
        setNeedsTotp(true);
        return;
      }
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  async function onVerifyTotp(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.twoFactor.verifyTotp({
        code: totpCode.trim(),
      });
      if (res.error) {
        setError(res.error.message ?? "Invalid authenticator code.");
        return;
      }
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed.");
    } finally {
      setBusy(false);
    }
  }

  async function onPasskeySignIn() {
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.signIn.passkey();
      if (res?.error) {
        setError(res.error.message ?? "Passkey sign-in failed.");
        return;
      }
      await onAuthenticated();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Passkey assertion cancelled.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto mt-[8vh] max-w-md space-y-6">
      <div className="flex flex-col items-center text-center gap-3">
        <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_6px_20px_-4px_rgba(225,29,72,0.45)]">
          <ShieldCheck className="size-6 text-rose-300" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Operator sign in
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Invite-only fleet access with mandatory MFA &amp; passkeys.
          </p>
        </div>
      </div>

      <Card className="p-6 space-y-5">
        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            {error}
          </div>
        )}

        {needsTotp ? (
          <form onSubmit={onVerifyTotp} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ops-totp">Authenticator code</Label>
              <Input
                id="ops-totp"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="6-digit code"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                required
              />
            </div>
            <Button type="submit" className="w-full" disabled={busy}>
              Verify &amp; continue
            </Button>
          </form>
        ) : (
          <>
            <Button
              type="button"
              className="w-full"
              onClick={onPasskeySignIn}
              disabled={busy}
            >
              <Fingerprint className="size-4" />
              Sign in with Passkey
            </Button>

            <div className="relative flex items-center py-0.5">
              <div className="flex-1 border-t border-border" />
              <span className="px-3 text-[11px] uppercase tracking-wider text-muted-foreground">
                or operator credentials
              </span>
              <div className="flex-1 border-t border-border" />
            </div>

            <form onSubmit={onPasswordSubmit} className="space-y-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="ops-email">Operator email</Label>
                <Input
                  id="ops-email"
                  type="email"
                  autoComplete="username webauthn"
                  placeholder="you@vein.run"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ops-password">Password</Label>
                <Input
                  id="ops-password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="••••••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <Button
                type="submit"
                variant="outline"
                className="w-full"
                disabled={busy}
              >
                Continue
                <ChevronRight className="size-4" />
              </Button>
            </form>
          </>
        )}

      </Card>
    </div>
  );
}

function MandatoryMfaSetup({
  user,
  onCompleted,
  onSignOut,
}: {
  user: NonNullable<OpsMe["user"]>;
  onCompleted: () => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  return (
    <div className="mx-auto mt-[6vh] max-w-lg space-y-6">
      <div className="flex flex-col items-center text-center gap-3">
        <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-b from-amber-500/25 to-primary/15 border border-amber-500/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]">
          <KeyRound className="size-6 text-amber-300" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Enroll MFA to access fleet
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Signed in as <code className="text-foreground">{user.email}</code>.
            Register a passkey or authenticator app before viewing production
            telemetry.
          </p>
        </div>
      </div>

      <Card className="p-6 space-y-5">
        <MfaEnrollmentControls onEnrolled={onCompleted} />
        <div className="pt-2 border-t border-border flex justify-end">
          <Button variant="ghost" size="xs" onClick={() => void onSignOut()}>
            <LogOut className="size-3.5" />
            Sign out
          </Button>
        </div>
      </Card>
    </div>
  );
}

function MfaEnrollmentControls({
  onEnrolled,
}: {
  onEnrolled: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [totpPassword, setTotpPassword] = useState("");
  const [totpUri, setTotpUri] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState("");

  async function onAddPasskey() {
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.passkey.addPasskey({
        name: "Operator Passkey",
      });
      if (res?.error) {
        setError(res.error.message ?? "Could not register passkey.");
        return;
      }
      toast.success("Passkey registered.");
      await onEnrolled();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Passkey registration cancelled.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function onStartTotp(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.twoFactor.enable({
        password: totpPassword,
      });
      if (res.error) {
        setError(res.error.message ?? "Could not enable TOTP.");
        return;
      }
      setTotpUri(
        res.data && "totpURI" in res.data ? res.data.totpURI : null,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start TOTP.");
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmTotp(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await opsAuthClient.twoFactor.verifyTotp({
        code: totpCode.trim(),
      });
      if (res.error) {
        setError(res.error.message ?? "Invalid 6-digit code.");
        return;
      }
      toast.success("Authenticator app enabled.");
      await onEnrolled();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          {error}
        </div>
      )}

      {/* Option 1: Passkey */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Fingerprint className="size-4 text-primary" />
          Passkey (Recommended)
        </div>
        <p className="text-xs text-muted-foreground">
          Use Touch ID, Face ID, or a hardware security key for passwordless,
          phishing-resistant access.
        </p>
        <Button
          type="button"
          className="w-full"
          onClick={onAddPasskey}
          disabled={busy}
        >
          <Fingerprint className="size-4" />
          Register Passkey
        </Button>
      </div>

      <div className="relative flex items-center">
        <div className="flex-1 border-t border-border" />
        <span className="px-3 text-[11px] uppercase tracking-wider text-muted-foreground">
          or
        </span>
        <div className="flex-1 border-t border-border" />
      </div>

      {/* Option 2: TOTP Authenticator */}
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Smartphone className="size-4 text-primary" />
          Authenticator app (TOTP)
        </div>
        {!totpUri ? (
          <form onSubmit={onStartTotp} className="space-y-2.5">
            <Input
              type="password"
              placeholder="Confirm operator password"
              value={totpPassword}
              onChange={(e) => setTotpPassword(e.target.value)}
              required
            />
            <Button
              type="submit"
              variant="outline"
              className="w-full"
              disabled={busy || !totpPassword}
            >
              Generate TOTP secret
            </Button>
          </form>
        ) : (
          <form onSubmit={onConfirmTotp} className="space-y-3">
            <div className="surface-well rounded-lg p-3 text-[11px] font-mono break-all select-all">
              {totpUri}
            </div>
            <Input
              inputMode="numeric"
              placeholder="Enter 6-digit code from app"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              required
            />
            <Button type="submit" className="w-full" disabled={busy}>
              Verify &amp; enable TOTP
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

function Dashboard({
  userEmail,
  signOut,
  onUnauthorized,
}: {
  userEmail?: string;
  signOut: () => Promise<void>;
  onUnauthorized: () => Promise<void>;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [interval, setIntervalValue] = useState("5");
  const [paused, setPaused] = useState(false);
  const [filters, setFilters] = useState({
    level: "",
    component: "",
    host: "",
    tenantId: "",
  });
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(
      () => setSearch(new URLSearchParams(filters).toString()),
      250,
    );
    return () => clearTimeout(timer);
  }, [filters, paused]);
  const common = {
    retry: false,
    gcTime: 0,
    refetchInterval: Number(interval) * 1000 || (false as const),
  };
  const fleet = useQuery({
    ...common,
    queryKey: ["fleet", id],
    queryFn: async ({ signal }) =>
      Promise.all([
        readOps<Overview>("overview", signal),
        readOps<Pool[]>("hosts", signal),
      ]),
  });
  const logs = useQuery({
    ...common,
    queryKey: ["logs", id, search],
    enabled: !!fleet.data && !paused,
    queryFn: ({ signal }) => readOps<LogLine[]>("logs?" + search, signal),
  });
  const denied = [fleet.error, logs.error].find(
    (e) => e instanceof ApiError && [401, 403, 503].includes(e.status),
  );
  useEffect(() => {
    if (denied) void onUnauthorized();
  }, [denied, onUnauthorized]);
  if (denied) return null;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Fleet overview
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground font-mono">
            {userEmail ? `${userEmail} · ` : ""}
            {fleet.data
              ? "Updated " + date(fleet.dataUpdatedAt)
              : fleet.isFetching
                ? "Connecting…"
                : "No data"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Select
            ariaLabel="Auto-refresh"
            className="w-24 h-8 text-xs"
            value={interval}
            onValueChange={setIntervalValue}
            options={[
              { value: "5", label: "5s" },
              { value: "15", label: "15s" },
              { value: "0", label: "Off" },
            ]}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void fleet.refetch();
              if (!paused && fleet.data) void logs.refetch();
            }}
          >
            <RefreshCw
              className={`size-3.5 ${fleet.isFetching ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            <LogOut className="size-3.5" />
            Sign out
          </Button>
        </div>
      </div>

      {(fleet.error || logs.error) && (
        <Card className="border-amber-500/35 bg-amber-500/5">
          <CardContent className="flex items-center gap-2.5 py-3.5 text-xs text-amber-200">
            <AlertTriangle className="size-4 shrink-0 text-amber-400" />
            <span role="alert">
              Refresh failed. Displayed data may be stale.
            </span>
          </CardContent>
        </Card>
      )}

      {fleet.data && <Fleet overview={fleet.data[0]} hosts={fleet.data[1]} />}

      {/* Live logs terminal card */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 p-4">
          <div className="mr-auto flex items-center gap-2">
            <Terminal className="size-4 text-primary" />
            <h2 className="text-sm font-semibold tracking-tight">Live logs</h2>
          </div>
          {(["level", "component"] as const).map((field) => (
            <Select
              key={field}
              ariaLabel={field}
              className="w-36 h-8 text-xs"
              value={filters[field]}
              onValueChange={(v) => setFilters((f) => ({ ...f, [field]: v }))}
              options={[
                { value: "", label: "All " + field + "s" },
                ...options(
                  field === "level"
                    ? ["info", "warn", "error"]
                    : ["control-plane", "host-agent", "engine", "quorum"],
                ),
              ]}
            />
          ))}
          {(["host", "tenantId"] as const).map((field) => (
            <Input
              key={field}
              type="search"
              aria-label={field}
              placeholder={field === "host" ? "Host" : "Tenant ID"}
              className="w-36 h-8 text-xs"
              value={filters[field]}
              onChange={(e) =>
                setFilters({ ...filters, [field]: e.target.value })
              }
            />
          ))}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPaused(!paused)}
          >
            {paused ? (
              <>
                <Play className="size-3.5" />
                Resume
              </>
            ) : (
              <>
                <Pause className="size-3.5" />
                Pause
              </>
            )}
          </Button>
        </div>
        <div className="px-4 pb-4">
          <div className="surface-well max-h-96 overflow-auto rounded-lg p-4 font-mono text-xs leading-6 whitespace-pre">
            {logs.data?.length
              ? logs.data.map((e, i) => (
                  <div
                    key={i}
                    className="w-max rounded px-1 hover:bg-white/[0.04]"
                  >
                    <span className="text-muted-foreground">
                      {new Date(e.timestamp).toISOString()}{" "}
                    </span>
                    <span
                      className={
                        e.level === "error"
                          ? "text-red-300"
                          : e.level === "warn"
                            ? "text-amber-300"
                            : "text-emerald-300"
                      }
                    >
                      {e.level.padEnd(7)}
                    </span>
                    {[
                      e.component.padEnd(14),
                      e.host,
                      e.tenantId ?? "—",
                      e.message,
                    ].join("  ")}
                  </div>
                ))
              : logs.isFetching
                ? "Loading…"
                : "No matching entries"}
          </div>
        </div>
      </Card>
    </>
  );
}

function Grid({ columns, rows }: { columns: string[]; rows: ReactNode[][] }) {
  return (
    <Table className="whitespace-nowrap tabular-nums">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {columns.map((c) => (
            <TableHead key={c}>{c}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length ? (
          rows.map((row, i) => (
            <TableRow key={i}>
              {row.map((c, j) => (
                <TableCell key={columns[j]}>{c ?? "—"}</TableCell>
              ))}
            </TableRow>
          ))
        ) : (
          <TableRow>
            <TableCell
              colSpan={columns.length}
              className="py-8 text-center text-xs text-muted-foreground"
            >
              No records
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}

function Meter({ value, title }: { value: number; title: string }) {
  if (!Number.isFinite(value)) return <>—</>;
  const pct = Math.min(100, Math.max(0, Math.round(value * 100)));
  return (
    <div title={title} className="flex items-center gap-2 text-xs">
      <div className="surface-well h-2 w-16 rounded-full overflow-hidden">
        <div
          className={
            value > 0.85
              ? "h-full rounded-full bg-gradient-to-r from-amber-500 to-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.5)]"
              : "h-full rounded-full bg-gradient-to-r from-rose-600 to-rose-400 shadow-[0_0_8px_rgba(244,63,94,0.45)]"
          }
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="font-mono text-[11px] tabular-nums">{pct}%</span>
    </div>
  );
}

function poolRow(h: Pool) {
  const status = (
    <Badge variant={h.status === "healthy" ? "success" : "destructive"}>
      {h.status}
    </Badge>
  );
  if (h.status === "unreachable")
    return [h.host, null, null, null, null, null, null, status];
  return [
    <div
      title={
        "RSS " +
        bytes(h.rss) +
        " · heap " +
        bytes(h.heap) +
        " · FDs " +
        (h.fds ?? "—")
      }
    >
      <div className="font-medium text-foreground">{h.host}</div>
      <div className="text-[11px] font-mono text-muted-foreground">
        {h.hostname}
      </div>
    </div>,
    <Badge variant="outline" className="font-mono text-[10px]">
      {h.region}
    </Badge>,
    <Meter
      value={h.load[0] / h.cores}
      title={h.load.map((n) => n.toFixed(2)).join(" / ")}
    />,
    <Meter
      value={1 - h.free / h.total}
      title={bytes(h.free) + " free of " + bytes(h.total)}
    />,
    h.diskTotal && h.diskFree != null ? (
      <Meter
        value={1 - h.diskFree / h.diskTotal}
        title={bytes(h.diskFree) + " free of " + bytes(h.diskTotal)}
      />
    ) : null,
    h.active,
    duration(h.uptime),
    status,
  ];
}

function Cells({
  rows,
}: {
  rows: { cell: Overview["cells"][number]; runtime?: Runtime }[];
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Grid
      columns={[
        "Tenant",
        "Host",
        "Epoch",
        "Votes",
        "Lease TTL",
        "State / PID",
        "DB / WAL",
        "Litestream",
        "Est. lag",
        "Last replica",
        "Snapshot",
        "Vault mirror",
        "Heartbeat",
      ]}
      rows={rows.map(({ cell: c, runtime: r }) => [
        <code className="text-xs">{c.tenant}</code>,
        c.host,
        c.epoch,
        c.votes,
        c.expires ? duration(Math.max(0, (c.expires - now) / 1000)) : null,
        c.archived
          ? "archived"
          : r
            ? r.state + " / " + (r.pid ?? "—")
            : "unknown",
        bytes(r?.dbBytes) + " / " + bytes(r?.walBytes),
        r ? (
          <Badge variant={r.replicating ? "success" : "destructive"}>
            {r.replicating ? "running" : "stopped"}
          </Badge>
        ) : (
          "unknown"
        ),
        duration(r?.lagSeconds),
        date(r?.lastReplica),
        date(r?.lastSnapshot),
        date(c.backupAt),
        date(r?.heartbeat),
      ])}
    />
  );
}

export function Fleet({
  overview: o,
  hosts,
}: {
  overview: Overview;
  hosts: Pool[];
}) {
  const index = new Map<string, Runtime>();
  for (const h of hosts)
    if (h.status !== "unreachable")
      for (const c of h.cells)
        index.set([h.host, c.tenantId, c.epoch].join("/"), c);
  const rows = o.cells.map((cell) => ({
    cell,
    runtime: index.get([cell.host, cell.tenant, cell.epoch].join("/")),
  }));
  const live = rows.filter(({ cell }) => !cell.archived);
  const backed = live.filter(
    ({ runtime: r }) =>
      r?.replicating &&
      r.lastSnapshot &&
      r.lagSeconds != null &&
      r.lagSeconds <= 120,
  ).length;
  const reachable = o.voters.filter((v) => v.reachable).length;
  const degraded =
    o.pools.degraded ||
    reachable !== o.voters.length ||
    backed < live.length ||
    live.some(({ cell }) => !cell.expires);
  const healthLabel = degraded
    ? "Degraded"
    : o.voters.length
      ? "Healthy"
      : "Unverified";
  const errorRate = o.traffic.requests
    ? ((100 * o.traffic.errors) / o.traffic.requests).toFixed(2) + "%"
    : "—";
  const backupPct = live.length
    ? Math.round((backed / live.length) * 100)
    : 100;

  return (
    <>
      <section className="grid gap-4 lg:grid-cols-3">
        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">Fleet health</CardTitle>
                <CardDescription>Pool hosts &amp; active cells</CardDescription>
              </div>
              <Server className="size-4 text-primary" />
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-baseline gap-2.5">
                <span
                  className={
                    "text-2xl font-semibold tracking-tight " +
                    (healthLabel === "Degraded"
                      ? "text-amber-300"
                      : healthLabel === "Healthy"
                        ? "text-emerald-300"
                        : "text-foreground")
                  }
                >
                  {healthLabel}
                </span>
                <span className="text-xs text-muted-foreground">
                  {o.active} active cell{o.active === 1 ? "" : "s"}
                </span>
              </div>

              <div className="divide-y divide-white/[0.06] text-xs">
                <div className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">Pool hosts</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {o.pools.healthy} / {o.pools.total}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">Active leases</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {o.leases.active}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">
                    Tenants / archived
                  </span>
                  <span className="font-mono text-foreground tabular-nums">
                    {o.tenants} / {o.archived}
                  </span>
                </div>
              </div>
            </div>

            <div className="surface-well flex items-center justify-between rounded-lg px-3 py-2 text-xs">
              <span className="text-muted-foreground">24h runs / steps</span>
              <span className="font-mono text-foreground tabular-nums">
                {o.usage.runs} · {o.usage.steps}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">
                  Quorum &amp; backups
                </CardTitle>
                <CardDescription>Voters &amp; Litestream LTX</CardDescription>
              </div>
              <Database className="size-4 text-primary" />
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="divide-y divide-white/[0.06] text-xs">
              <div className="flex items-center justify-between py-2">
                <span className="text-muted-foreground">Quorum voters</span>
                <span className="font-mono text-foreground tabular-nums">
                  {reachable} / {o.voters.length}
                </span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-muted-foreground">
                  Litestream backups
                </span>
                <span className="font-mono text-foreground tabular-nums">
                  {backed} / {live.length}
                </span>
              </div>
            </div>

            <div className="surface-well rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  Backup coverage · {backupPct}%
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
                <div
                  className={
                    backupPct < 100
                      ? "h-full rounded-full bg-gradient-to-r from-amber-500 to-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.5)]"
                      : "h-full rounded-full bg-gradient-to-r from-rose-600 to-rose-400 shadow-[0_0_10px_rgba(244,63,94,0.6)]"
                  }
                  style={{ width: `${Math.max(4, backupPct)}%` }}
                />
              </div>
              <div className="text-[11px] font-mono text-muted-foreground tabular-nums">
                {backed} of {live.length} live cells within 120s lag
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">
                  Traffic &amp; reliability
                </CardTitle>
                <CardDescription>Controller &amp; pool ingress</CardDescription>
              </div>
              <Activity className="size-4 text-primary" />
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-baseline gap-2.5">
                <span className="text-2xl font-semibold tabular-nums">
                  {errorRate}
                </span>
                <span className="text-xs text-muted-foreground">
                  HTTP 5xx rate
                </span>
              </div>
              <div className="divide-y divide-white/[0.06] text-xs">
                <div className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">Requests</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {o.traffic.requests.toLocaleString()}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">Errors</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {o.traffic.errors.toLocaleString()}
                  </span>
                </div>
              </div>
            </div>

            <div className="surface-well flex items-center justify-between rounded-lg px-3 py-2 text-xs">
              <span className="text-muted-foreground">24h egress</span>
              <span className="font-mono text-foreground tabular-nums">
                {bytes(Number(o.usage.egress))}
              </span>
            </div>
          </CardContent>
        </Card>
      </section>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between p-4">
          <h2 className="text-sm font-semibold tracking-tight">Pool hosts</h2>
          <span className="text-xs font-mono text-muted-foreground">
            {o.pools.healthy}/{o.pools.total} healthy
          </span>
        </div>
        <Grid
          columns={[
            "Host",
            "Region",
            "CPU load / core",
            "RAM",
            "Disk",
            "Active",
            "Uptime",
            "Status",
          ]}
          rows={hosts.map(poolRow)}
        />
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2.5 p-4">
          <h2 className="mr-auto text-sm font-semibold tracking-tight">
            Quorum, leases &amp; cells
          </h2>
          {o.voters.map((v) => (
            <Badge
              key={v.id}
              variant={v.reachable ? "secondary" : "destructive"}
              className="font-mono text-[10px]"
            >
              Voter {v.id} ·{" "}
              {v.reachable
                ? v.live +
                  "/" +
                  v.votes +
                  " live votes · " +
                  v.epochs +
                  " distinct epochs"
                : "unreachable"}
            </Badge>
          ))}
        </div>
        <Cells rows={rows} />
        <div className="p-4 pt-3">
          <p className="surface-well rounded-lg px-3 py-2 text-[11px] text-muted-foreground">
            Backups count running sidecars with a snapshot and at most two
            minutes of estimated lag. Lag compares local DB and WAL modification
            times with the latest LTX write. PID identifies the launcher on
            systemd hosts.
          </p>
        </div>
      </Card>

      <Card className="p-4">
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
            Recent failovers and audit activity
          </summary>
          <pre className="surface-well mt-3 overflow-auto rounded-lg p-3.5 text-xs leading-relaxed">
            {[
              "Promotions",
              ...o.failovers.map((e) => date(e.at) + "  " + e.tenant),
              "",
              "Audit",
              ...o.audit.map((e) => date(e.at) + "  " + e.action),
            ].join("\n")}
          </pre>
        </details>
      </Card>
    </>
  );
}
