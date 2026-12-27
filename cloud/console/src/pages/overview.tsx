import { Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  CreditCard,
  Key,
  Plus,
  Radio,
  Server,
  Sparkles,
} from "lucide-react";
import { useState, type FormEvent } from "react";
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
  const regions = overview?.regions ?? ["iad"];
  const tier = overview?.tier ?? "prepaid";

  const activeCount = tenants.filter((t) => t.active).length;
  const activeKeyCount = keys.filter((k) => !k.revoked_at).length;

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

  // Day-0 Guided Onboarding Experience (when user has no apps yet)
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
          {/* Step 1 */}
          <Card className="border-primary/35">
            <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
              <div className="flex items-start gap-3">
                <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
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

          {/* Step 2 */}
          <Card className="opacity-70">
            <CardHeader className="flex-row items-center justify-between gap-4 space-y-0">
              <div className="flex items-start gap-3">
                <div className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-semibold text-muted-foreground">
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

          {/* Step 3 */}
          <Card className="opacity-70">
            <CardHeader className="space-y-3">
              <div className="flex items-start gap-3">
                <div className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-semibold text-muted-foreground">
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
              <div className="ml-10 flex items-center justify-between rounded-lg border border-border bg-background/80 px-3 py-2">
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

  // Returning User Operational Overview
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Monitor your apps and jump straight into live runs or events.
          </p>
        </div>
        <Button
          onClick={() => {
            setRegion(regions[0] ?? "iad");
            setCreateOpen(true);
          }}
        >
          <Plus className="size-4" />
          New app
        </Button>
      </div>

      {/* Gentle Day-1 setup nudge if apps exist but no active keys yet */}
      {activeKeyCount === 0 && (
        <Card className="border-primary/30 bg-primary/5">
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

      {/* Clean operational KPIs */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Apps</span>
              <Server className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {tenants.length}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {activeCount} healthy
            {tenants.length - activeCount > 0
              ? ` · ${tenants.length - activeCount} pending`
              : ""}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Active API keys</span>
              <Key className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {activeKeyCount}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            <Link
              to="/settings"
              className="hover:text-foreground transition-colors"
            >
              Manage keys →
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Balance</span>
              <CreditCard className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {formatMoney(balance)}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            <Link
              to="/settings"
              className="hover:text-foreground transition-colors capitalize"
            >
              {tier} plan · View billing →
            </Link>
          </CardContent>
        </Card>
      </div>

      {/* Apps list */}
      <div className="space-y-3">
        <h2 className="text-base font-semibold tracking-tight">Your apps</h2>
        <div className="grid gap-4 md:grid-cols-2">
          {tenants.map((t) => {
            const showInfra = advancedMode || Boolean(expandedInfra[t.id]);
            const appKeyCount = keys.filter(
              (k) => k.tenant === t.id && !k.revoked_at,
            ).length;
            return (
              <Card
                key={t.id}
                className="transition-colors hover:border-primary/40"
              >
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
                  {/* Progressive disclosure: infra details only in Advanced mode or on click */}
                  {showInfra && (
                    <dl className="grid grid-cols-3 gap-3 rounded-lg border border-border/70 bg-background/50 p-3 text-xs">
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

                    <div className="flex items-center gap-1.5">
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
