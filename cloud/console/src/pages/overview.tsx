import { Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Key,
  Plus,
  Radio,
  Sparkles,
} from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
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
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status-badge";
import { useCloud } from "@/lib/cloud-context";
import { formatDateTime, formatMoney } from "@/lib/utils";

export function OverviewPage() {
  const { overview, api, refreshOverview, setSelectedTenantId, advancedMode } =
    useCloud();
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [region, setRegion] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [expandedInfra, setExpandedInfra] = useState<Record<string, boolean>>(
    {},
  );
  const [copiedCmd, setCopiedCmd] = useState(false);

  const tenants = overview?.tenants ?? [];
  const keys = overview?.keys ?? [];
  const balance = overview?.balance ?? 0;
  const ledger = overview?.ledger ?? [];
  const regions = overview?.regions ?? ["iad"];
  const tier = overview?.tier ?? "prepaid";

  const activeCount = tenants.filter((t) => t.active).length;
  const activeKeys = keys.filter((k) => !k.revoked_at);
  const reservedCents = useMemo(
    () =>
      ledger
        .filter((l) => l.cents < 0)
        .reduce((acc, l) => acc + Math.abs(l.cents), 0),
    [ledger],
  );
  const totalAddedCents = useMemo(
    () =>
      ledger
        .filter((l) => l.cents > 0)
        .reduce((acc, l) => acc + l.cents, 0),
    [ledger],
  );
  const usedPct =
    totalAddedCents > 0
      ? Math.min(100, Math.round((reservedCents / totalAddedCents) * 100))
      : 0;

  const balanceSeries = useMemo(() => {
    const sorted = [...ledger].sort(
      (a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );
    let running = 0;
    const pts = sorted.map((entry) => {
      running += entry.cents;
      return {
        label: new Date(entry.created_at)
          .toLocaleDateString("en-US", { month: "short", day: "numeric" })
          .toUpperCase(),
        balance: Number((running / 100).toFixed(2)),
      };
    });
    if (pts.length > 0) {
      pts.push({
        label: "TODAY",
        balance: Number((balance / 100).toFixed(2)),
      });
    }
    return pts;
  }, [ledger, balance]);

  // Subtle decorative 24-bar pulse strip reflecting active apps / reservations
  const miniBars = useMemo(() => {
    const base = [
      18, 22, 16, 28, 34, 24, 20, 42, 36, 26, 30, 52, 46, 32, 38, 64, 54, 42,
      48, 72, 62, 58, 78, 88,
    ];
    return base.map((h, i) => ({
      id: i,
      height: activeCount > 0 ? h : 12,
      active: i >= 24 - Math.max(4, activeCount * 4),
    }));
  }, [activeCount]);

  async function onProvision(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await api("provision", {
        name: name.trim(),
        region: region || regions[0] || "iad",
        operation: crypto.randomUUID(),
      });
      toast.success(`App "${name.trim()}" created.`);
      setName("");
      setCreateOpen(false);
      await refreshOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create app");
    } finally {
      setSubmitting(false);
    }
  }

  // Day-0 Guided Onboarding Experience
  if (tenants.length === 0) {
    return (
      <div className="max-w-3xl mx-auto space-y-6 py-4">
        <div className="space-y-2">
          <Badge variant="default" className="gap-1.5">
            <Sparkles className="size-3" />
            Get started
          </Badge>
          <h1 className="text-3xl font-semibold tracking-tight">
            Welcome to Vein Cloud
          </h1>
          <p className="text-sm text-muted-foreground">
            Run durable TypeScript workflows in minutes. Complete these three
            steps to send your first event.
          </p>
        </div>

        <div className="space-y-3">
          <Card className="border-primary/35">
            <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
              <div className="flex items-start gap-3">
                <div className="btn-3d-primary flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-primary-foreground">
                  1
                </div>
                <div>
                  <CardTitle className="text-base">
                    Create your first app
                  </CardTitle>
                  <CardDescription className="mt-0.5">
                    Each app provisions an isolated durable workflow engine with
                    automatic backups.
                  </CardDescription>
                </div>
              </div>
              <Button
                onClick={() => {
                  setRegion(regions[0] ?? "iad");
                  setCreateOpen(true);
                }}
              >
                <Plus className="size-4" />
                Create app
              </Button>
            </CardHeader>
          </Card>

          <Card className="opacity-75">
            <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
              <div className="flex items-start gap-3">
                <div className="surface-well flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-muted-foreground">
                  2
                </div>
                <div>
                  <CardTitle className="text-base">
                    Generate an event API key
                  </CardTitle>
                  <CardDescription className="mt-0.5">
                    Issue a scoped <code>VEIN_EVENT_KEY</code> to authenticate
                    events from your backend.
                  </CardDescription>
                </div>
              </div>
              <Badge variant="outline">Next</Badge>
            </CardHeader>
          </Card>

          <Card className="opacity-75">
            <CardHeader className="space-y-3">
              <div className="flex items-start gap-3">
                <div className="surface-well flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-muted-foreground">
                  3
                </div>
                <div>
                  <CardTitle className="text-base">
                    Install the SDK &amp; send an event
                  </CardTitle>
                  <CardDescription className="mt-0.5">
                    Install <code>@vein-dev/sdk</code> and watch your first run
                    stream live in Runs.
                  </CardDescription>
                </div>
              </div>
              <div className="surface-well ml-10 flex items-center justify-between rounded-lg px-3 py-2">
                <code className="text-xs">bun add @vein-dev/sdk</code>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    navigator.clipboard?.writeText("bun add @vein-dev/sdk");
                    setCopiedCmd(true);
                    toast.success("Copied install command.");
                    setTimeout(() => setCopiedCmd(false), 1800);
                  }}
                >
                  {copiedCmd ? (
                    <Check className="size-3.5" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </Button>
              </div>
            </CardHeader>
          </Card>
        </div>

        <ProvisionAppDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          name={name}
          setName={setName}
          region={region}
          setRegion={setRegion}
          regions={regions}
          tier={tier}
          balance={balance}
          submitting={submitting}
          onSubmit={onProvision}
        />
      </div>
    );
  }

  // Returning User Operational Overview (OpenCode-inspired tactile crimson bento)
  return (
    <div className="space-y-7">
      {/* Hero section: Big metric + action button + full-bleed chart + recessed timeline pill */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">
              {formatMoney(balance)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Workspace balance · {activeCount} active{" "}
              {activeCount === 1 ? "app" : "apps"} ·{" "}
              {formatMoney(reservedCents)} reserved
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Link to="/billing">
              <Button variant="outline" size="sm">
                Billing details
                <ChevronRight className="size-3.5 text-muted-foreground" />
              </Button>
            </Link>
            <Button
              size="sm"
              onClick={() => {
                setRegion(regions[0] ?? "iad");
                setCreateOpen(true);
              }}
            >
              <Plus className="size-3.5" />
              New app
            </Button>
          </div>
        </div>

        {/* Wide crimson telemetry chart */}
        {balanceSeries.length > 1 && (
          <div className="space-y-2.5">
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={balanceSeries}
                  margin={{ top: 12, right: 16, left: -12, bottom: 4 }}
                >
                  <defs>
                    <linearGradient
                      id="veinHeroFill"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="0%"
                        stopColor="#f43f5e"
                        stopOpacity={0.28}
                      />
                      <stop
                        offset="100%"
                        stopColor="#e11d48"
                        stopOpacity={0.0}
                      />
                    </linearGradient>
                  </defs>
                  <CartesianGrid
                    stroke="rgba(255,255,255,0.06)"
                    vertical={false}
                  />
                  <XAxis dataKey="label" hide />
                  <YAxis
                    stroke="#6b6b78"
                    fontSize={11}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v) => `$${v}`}
                  />
                  <ReferenceLine
                    y={Number(((totalAddedCents || 14500) / 100).toFixed(0))}
                    stroke="rgba(255,255,255,0.14)"
                    strokeDasharray="3 4"
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#16161c",
                      border: "1px solid rgba(255,255,255,0.1)",
                      borderRadius: "10px",
                      boxShadow: "0 12px 28px rgba(0,0,0,0.65)",
                      fontSize: "12px",
                    }}
                    formatter={(val) => [
                      `$${Number(val).toFixed(2)}`,
                      "Balance",
                    ]}
                  />
                  <Area
                    type="monotone"
                    dataKey="balance"
                    stroke="#f43f5e"
                    strokeWidth={2}
                    fill="url(#veinHeroFill)"
                    isAnimationActive={false}
                    dot={(props) => {
                      const isLast = props.index === balanceSeries.length - 1;
                      if (!isLast) return <g key={props.index} />;
                      return (
                        <g key={props.index}>
                          <circle
                            cx={props.cx}
                            cy={props.cy}
                            r={7}
                            fill="rgba(244,63,94,0.22)"
                          />
                          <circle
                            cx={props.cx}
                            cy={props.cy}
                            r={3.5}
                            fill="#0d0d10"
                            stroke="#f43f5e"
                            strokeWidth={2}
                          />
                        </g>
                      );
                    }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>

            {/* Recessed timeline pill bar */}
            <div className="surface-well flex items-center justify-between rounded-lg px-4 py-1.5 text-[11px] font-mono tracking-wide text-muted-foreground">
              {balanceSeries.map((pt, i) => (
                <span
                  key={`${pt.label}-${i}`}
                  className={
                    i === balanceSeries.length - 1
                      ? "text-foreground font-medium"
                      : ""
                  }
                >
                  {pt.label}
                </span>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground px-0.5">
              <div className="flex items-center gap-2">
                <span className="inline-block size-2 rounded-sm bg-primary shadow-[0_0_8px_rgba(244,63,94,0.7)]" />
                <span>
                  <strong className="text-foreground">
                    {tenants[0]?.name}
                  </strong>{" "}
                  is active in {tenants[0]?.host.toUpperCase()}
                </span>
              </div>
              <div className="flex items-center gap-4 text-[11px]">
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-0.5 rounded-full bg-primary" />
                  Balance
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-0.5 rounded-full bg-white/30" />
                  Top-up cap
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Day-1 setup nudge if apps exist but no active keys yet */}
      {activeKeys.length === 0 && (
        <Card className="border-primary/35">
          <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
            <div className="flex items-center gap-3">
              <CheckCircle2 className="size-5 text-primary shrink-0" />
              <div>
                <div className="text-sm font-medium">
                  App created — create an API key to start sending events
                </div>
                <p className="text-xs text-muted-foreground">
                  Issue an event key in Settings, then follow the Quickstart
                  snippet.
                </p>
              </div>
            </div>
            <Link to="/settings">
              <Button size="sm">
                Create API key
                <ArrowRight className="size-3.5" />
              </Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {/* 3-Column Tactile Bento Cards (OpenCode-inspired) */}
      <section className="grid gap-4 lg:grid-cols-3">
        {/* Card 1: Apps & Activity */}
        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">Apps</CardTitle>
                <CardDescription>Isolated workflow engines</CardDescription>
              </div>
              <Link
                to="/runs"
                className="text-muted-foreground hover:text-foreground transition-colors"
                aria-label="Inspect runs"
              >
                <ChevronRight className="size-4" />
              </Link>
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-baseline gap-2.5">
                <span className="text-2xl font-semibold tabular-nums">
                  {tenants.length}
                </span>
                <span className="text-xs text-muted-foreground">
                  {activeCount} healthy cell{activeCount === 1 ? "" : "s"}
                </span>
              </div>

              {/* Crimson mini bar sparkline */}
              <div className="flex items-end gap-1 h-9">
                {miniBars.map((bar) => (
                  <div
                    key={bar.id}
                    className="flex-1 h-full rounded-[2px] bg-white/[0.045] flex items-end overflow-hidden"
                  >
                    <div
                      className={
                        bar.active
                          ? "w-full rounded-[2px] bg-gradient-to-t from-primary to-rose-400 shadow-[0_0_8px_rgba(244,63,94,0.45)]"
                          : "w-full rounded-[2px] bg-primary/25"
                      }
                      style={{ height: `${bar.height}%` }}
                    />
                  </div>
                ))}
              </div>

              <div className="divide-y divide-white/[0.06] text-xs pt-1">
                {tenants.slice(0, 3).map((t) => (
                  <div
                    key={t.id}
                    className="flex items-center justify-between py-2"
                  >
                    <span className="text-muted-foreground">{t.name}</span>
                    <span className="font-mono text-foreground">
                      {t.host.toUpperCase()} · {t.active ? "Active" : "Pending"}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="surface-well flex items-center justify-between rounded-lg px-3 py-2 text-xs">
              <span className="text-muted-foreground">Regions online</span>
              <span className="font-mono uppercase text-foreground">
                {regions.join(" · ")}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Card 2: API Keys */}
        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">API keys</CardTitle>
                <CardDescription>Scoped event credentials</CardDescription>
              </div>
              <Link
                to="/keys"
                className="text-muted-foreground hover:text-foreground transition-colors"
                aria-label="Manage API keys"
              >
                <ChevronRight className="size-4" />
              </Link>
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="divide-y divide-white/[0.06] text-xs">
              {keys.slice(0, 3).map((k) => {
                const appName =
                  tenants.find((t) => t.id === k.tenant)?.name ?? "App";
                return (
                  <div
                    key={k.id}
                    className="flex items-center justify-between gap-2 py-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="surface-well flex size-6 shrink-0 items-center justify-center rounded-full">
                        <Key
                          className={`size-3 ${k.revoked_at ? "text-muted-foreground" : "text-primary"}`}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="font-medium text-foreground truncate">
                          {appName}
                        </div>
                        <code className="text-[10px] text-muted-foreground">
                          {k.id.slice(0, 12)}…
                        </code>
                      </div>
                    </div>
                    <Badge
                      variant={k.revoked_at ? "secondary" : "success"}
                      className="text-[10px]"
                    >
                      {k.revoked_at ? "Revoked" : "Active"}
                    </Badge>
                  </div>
                );
              })}
            </div>

            <div className="surface-well flex items-center justify-between rounded-lg px-3 py-2 text-xs">
              <span className="text-muted-foreground">Active event keys</span>
              <span className="font-mono font-medium tabular-nums text-foreground">
                {activeKeys.length} of {keys.length}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Card 3: Billing */}
        <Card className="surface-raised-hover flex flex-col justify-between">
          <CardHeader className="pb-3">
            <div className="flex items-start justify-between">
              <div>
                <CardTitle className="text-base">Billing</CardTitle>
                <CardDescription className="capitalize">
                  {tier} · Pay as you go
                </CardDescription>
              </div>
              <Link
                to="/billing"
                className="text-muted-foreground hover:text-foreground transition-colors"
                aria-label="Open billing"
              >
                <ChevronRight className="size-4" />
              </Link>
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between space-y-4">
            <div className="divide-y divide-white/[0.06] text-xs">
              <div className="flex items-baseline justify-between py-2.5">
                <span className="text-muted-foreground">Balance</span>
                <span className="text-2xl font-semibold tabular-nums text-foreground">
                  {formatMoney(balance)}
                </span>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <span className="text-muted-foreground">Active cell rate</span>
                <span className="font-mono text-foreground">
                  {formatMoney(tenants.length * 2900)} / mo
                </span>
              </div>
            </div>

            {/* Recessed progress well matching OpenCode's Workspace limit well */}
            <div className="surface-well rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  Credits allocated · {usedPct}%
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-rose-600 to-rose-400 shadow-[0_0_10px_rgba(244,63,94,0.6)]"
                  style={{ width: `${Math.max(4, usedPct)}%` }}
                />
              </div>
              <div className="text-[11px] font-mono text-muted-foreground tabular-nums">
                <span className="text-foreground">
                  {formatMoney(reservedCents)}
                </span>{" "}
                of {formatMoney(totalAddedCents || balance)} added
              </div>
            </div>
          </CardContent>
        </Card>
      </section>

      {/* Apps quick-access cards */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            Your apps
          </h2>
          <span className="text-xs text-muted-foreground">
            Jump into runs or inspect cell infrastructure
          </span>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {tenants.map((t) => {
            const showInfra = advancedMode || Boolean(expandedInfra[t.id]);
            const appKeyCount = keys.filter(
              (k) => k.tenant === t.id && !k.revoked_at,
            ).length;
            return (
              <Card key={t.id} className="surface-raised-hover">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-base truncate">
                          {t.name}
                        </CardTitle>
                        <Badge
                          variant="outline"
                          className="font-mono text-[10px]"
                        >
                          {t.host.toUpperCase()}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {appKeyCount} active{" "}
                        {appKeyCount === 1 ? "key" : "keys"} · Last backup{" "}
                        {t.backup_at ? formatDateTime(t.backup_at) : "pending"}
                      </p>
                    </div>
                    <StatusBadge status={t.active ? "Active" : "Pending"} />
                  </div>
                </CardHeader>

                <CardContent className="space-y-3">
                  {showInfra && (
                    <dl className="surface-well grid grid-cols-3 gap-3 rounded-lg p-3 text-xs">
                      <div>
                        <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                          Epoch
                        </dt>
                        <dd className="mt-0.5 font-mono tabular-nums">
                          {t.epoch}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                          Credentials
                        </dt>
                        <dd className="mt-0.5 font-mono">
                          v{t.credential_version}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                          Cell ID
                        </dt>
                        <dd className="mt-0.5 font-mono truncate" title={t.id}>
                          {t.id.slice(0, 8)}
                        </dd>
                      </div>
                    </dl>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {!advancedMode ? (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedInfra((prev) => ({
                            ...prev,
                            [t.id]: !prev[t.id],
                          }))
                        }
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                      >
                        {showInfra ? (
                          <ChevronDown className="size-3" />
                        ) : (
                          <ChevronRight className="size-3" />
                        )}
                        Infrastructure
                      </button>
                    ) : (
                      <span />
                    )}

                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setSelectedTenantId(t.id);
                          void navigate({ to: "/events" });
                        }}
                      >
                        <Radio className="size-3.5" />
                        Events
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => {
                          setSelectedTenantId(t.id);
                          void navigate({ to: "/runs" });
                        }}
                      >
                        <Activity className="size-3.5" />
                        Runs
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </section>

      <ProvisionAppDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        name={name}
        setName={setName}
        region={region}
        setRegion={setRegion}
        regions={regions}
        tier={tier}
        balance={balance}
        submitting={submitting}
        onSubmit={onProvision}
      />
    </div>
  );
}

function ProvisionAppDialog({
  open,
  onOpenChange,
  name,
  setName,
  region,
  setRegion,
  regions,
  tier,
  balance,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  name: string;
  setName: (v: string) => void;
  region: string;
  setRegion: (v: string) => void;
  regions: string[];
  tier: string;
  balance: number;
  submitting: boolean;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New app</DialogTitle>
          <DialogDescription>
            {tier === "prepaid"
              ? `Reserves $29.00 from your ${formatMoney(balance)} prepaid balance.`
              : `Uses one cell seat from your ${tier} plan.`}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="app-name">App name</Label>
            <Input
              id="app-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Production"
              maxLength={48}
              pattern="[a-zA-Z0-9_ \-]+"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label>Region</Label>
            <Select
              ariaLabel="Region"
              value={region || regions[0] || "iad"}
              onValueChange={setRegion}
              options={regions.map((r) => ({
                value: r,
                label: r.toUpperCase(),
              }))}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || !name.trim()}>
              {tier === "prepaid" ? "Create ($29)" : "Create app"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
