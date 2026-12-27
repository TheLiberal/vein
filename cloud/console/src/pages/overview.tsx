import { useNavigate } from "@tanstack/react-router";
import {
  Activity,
  CreditCard,
  Key,
  Plus,
  Server,
  ShieldCheck,
} from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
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
  const { overview, api, refreshOverview, setSelectedTenantId } = useCloud();
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [region, setRegion] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const tenants = overview?.tenants ?? [];
  const keys = overview?.keys ?? [];
  const balance = overview?.balance ?? 0;
  const ledger = overview?.ledger ?? [];
  const regions = overview?.regions ?? ["iad"];
  const tier = overview?.tier ?? "prepaid";

  const activeCount = tenants.filter((t) => t.active).length;
  const activeKeyCount = keys.filter((k) => !k.revoked_at).length;

  const balanceSeries = useMemo(() => {
    const sorted = [...ledger].sort(
      (a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );
    let running = 0;
    return sorted.map((entry) => {
      running += entry.cents;
      return {
        time: new Date(entry.created_at).toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        }),
        balance: Number((running / 100).toFixed(2)),
        delta: Number((entry.cents / 100).toFixed(2)),
      };
    });
  }, [ledger]);

  async function onProvision(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await api("provision", {
        name: name.trim(),
        region: region || regions[0] || "iad",
        operation: crypto.randomUUID(),
      });
      toast.success(`Tenant "${name.trim()}" provisioned.`);
      setName("");
      setCreateOpen(false);
      await refreshOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Provisioning failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Isolated workflow cells with local durability and asynchronous
            disaster recovery.
          </p>
        </div>
        <Button
          onClick={() => {
            setRegion(regions[0] ?? "iad");
            setCreateOpen(true);
          }}
        >
          <Plus className="size-4" />
          New tenant
        </Button>
      </div>

      {/* KPI cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Isolated cells</span>
              <Server className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {tenants.length}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {activeCount} active · {tenants.length - activeCount} pending lease
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Prepaid balance</span>
              <CreditCard className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {formatMoney(balance)}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground capitalize">
            Plan tier: {tier}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Active event keys</span>
              <Key className="size-4 text-muted-foreground" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {activeKeyCount}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {keys.length - activeKeyCount} revoked across workspace
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center justify-between">
              <span>Available regions</span>
              <ShieldCheck className="size-4 text-primary" />
            </CardDescription>
            <div className="text-2xl font-semibold tabular-nums">
              {regions.length}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground font-mono uppercase">
            {regions.join(" · ")}
          </CardContent>
        </Card>
      </div>

      {/* Credit trajectory chart */}
      {balanceSeries.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Credit balance history</CardTitle>
            <CardDescription>
              Cumulative workspace ledger balance across reservations and
              top-ups.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="h-52 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={balanceSeries}
                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="veinBalance" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#e11d48" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="#e11d48" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid
                    stroke="#1f1f29"
                    strokeDasharray="3 3"
                    vertical={false}
                  />
                  <XAxis
                    dataKey="time"
                    stroke="#71717a"
                    fontSize={11}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    stroke="#71717a"
                    fontSize={11}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v) => `$${v}`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#101016",
                      border: "1px solid #272734",
                      borderRadius: "8px",
                      fontSize: "12px",
                    }}
                    formatter={(val) => [`$${Number(val).toFixed(2)}`, "Balance"]}
                  />
                  <Area
                    type="monotone"
                    dataKey="balance"
                    stroke="#e11d48"
                    strokeWidth={2}
                    fill="url(#veinBalance)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Tenants grid */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold tracking-tight">Tenants</h2>
          <span className="text-xs text-muted-foreground">
            Click a tenant to inspect live runs
          </span>
        </div>

        {tenants.length === 0 ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center justify-center py-12 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-muted/50 mb-3">
                <Server className="size-5 text-muted-foreground" />
              </div>
              <h3 className="text-sm font-semibold">No tenants yet</h3>
              <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                Provision your first isolated workflow engine. Each tenant gets
                a private SQLite cell, scoped credentials, and continuous backup
                replication.
              </p>
              <Button
                className="mt-4"
                size="sm"
                onClick={() => {
                  setRegion(regions[0] ?? "iad");
                  setCreateOpen(true);
                }}
              >
                <Plus className="size-3.5" />
                Create tenant
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {tenants.map((t) => (
              <Card
                key={t.id}
                className="group transition-colors hover:border-primary/40"
              >
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <CardTitle className="text-base truncate">
                        {t.name}
                      </CardTitle>
                      <code className="mt-0.5 block text-[11px] text-muted-foreground truncate">
                        {t.id}
                      </code>
                    </div>
                    <StatusBadge status={t.active ? "Active" : "Pending"} />
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border/70 bg-background/50 p-3 text-xs sm:grid-cols-4">
                    <div>
                      <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        Cell
                      </dt>
                      <dd className="mt-0.5 font-mono font-medium">
                        {t.host.toUpperCase()}
                      </dd>
                    </div>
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
                        Creds
                      </dt>
                      <dd className="mt-0.5 font-mono">
                        v{t.credential_version}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        Backup
                      </dt>
                      <dd className="mt-0.5 truncate text-muted-foreground">
                        {t.backup_at ? formatDateTime(t.backup_at) : "Unverified"}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline" className="font-mono text-[10px]">
                      epoch-{t.epoch}
                    </Badge>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        setSelectedTenantId(t.id);
                        void navigate({ to: "/runs" });
                      }}
                    >
                      <Activity className="size-3.5" />
                      Inspect runs
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Provision tenant modal */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New tenant</DialogTitle>
            <DialogDescription>
              {tier === "prepaid"
                ? `Reserves $29.00 from your ${formatMoney(balance)} prepaid balance.`
                : `Uses one cell seat from your ${tier} plan.`}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onProvision} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="tenant-name">Tenant name</Label>
              <Input
                id="tenant-name"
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
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={submitting || !name.trim()}>
                {tier === "prepaid" ? "Reserve $29" : "Create cell"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
