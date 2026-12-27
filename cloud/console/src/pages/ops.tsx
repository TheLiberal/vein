import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Database,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import { ApiError, CONTROL_BASE } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import type {
  LogLine,
  Overview,
  Pool,
  Runtime,
} from "../../../control-plane/ops-types";

const storage = "vein-ops-token";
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

async function read<T>(
  path: string,
  token: string,
  signal: AbortSignal,
): Promise<T> {
  const res = await fetch(CONTROL_BASE + "/ops/" + path, {
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!res.ok)
    throw new ApiError(
      res.status,
      res.status === 503 ? "Operator service unavailable." : "Access denied.",
    );
  return res.json();
}

export default function Operations() {
  const { token, isSessionToken, logout } = useCloud();
  const [credential, setCredential] = useState(() =>
    isSessionToken ? "" : (sessionStorage.getItem(storage) ?? ""),
  );
  const [denied, setDenied] = useState("");
  const session = !credential && isSessionToken && !denied;
  const key = session ? token : credential;
  const [attempt, setAttempt] = useState(0);
  function reset(message: string) {
    sessionStorage.removeItem(storage);
    setCredential("");
    setDenied(message);
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Sticky tactile header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1520px] items-center justify-between gap-4 px-4 sm:px-8">
          <div className="flex items-center gap-3">
            <Link to="/" className="flex items-center gap-2.5 group">
              <div className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_2px_8px_-2px_rgba(225,29,72,0.4)]">
                <img src="/favicon.svg" alt="" className="size-4.5" />
              </div>
              <span className="text-sm font-semibold tracking-tight text-foreground">
                Vein{" "}
                <span className="font-normal text-muted-foreground">Cloud</span>
              </span>
            </Link>
            <Badge variant="default" className="font-mono text-[10px]">
              Internal operations
            </Badge>
          </div>

          <Link to="/">
            <Button variant="ghost" size="xs">
              <ArrowLeft className="size-3.5" />
              Customer console
            </Button>
          </Link>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1520px] flex-1 space-y-6 px-4 py-6 sm:px-8 sm:py-8">
        {key ? (
          <Dashboard
            key={attempt}
            token={key}
            session={session}
            reset={reset}
            signOut={() => {
              reset("Signed out.");
              if (session) void logout();
            }}
          />
        ) : (
          <div className="mx-auto mt-[10vh] max-w-md space-y-6">
            <div className="flex flex-col items-center text-center gap-3">
              <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_6px_20px_-4px_rgba(225,29,72,0.45)]">
                <ShieldCheck className="size-6 text-rose-300" />
              </div>
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">
                  Fleet access
                </h1>
                <p className="mt-1 text-sm text-muted-foreground">
                  Use your operator token to inspect fleet health, quorum
                  voters, and live logs.
                </p>
              </div>
            </div>

            <Card className="p-6 space-y-5">
              {denied && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
                >
                  <AlertTriangle className="size-3.5 shrink-0" />
                  {denied}
                </div>
              )}
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  const value = String(
                    new FormData(e.currentTarget).get("key"),
                  ).trim();
                  if (value) {
                    setAttempt((a) => a + 1);
                    setCredential(value);
                  }
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="ops-key">Operator token</Label>
                  <Input
                    id="ops-key"
                    name="key"
                    type="password"
                    autoComplete="off"
                    placeholder="Paste OPERATOR_TOKEN"
                    required
                  />
                </div>
                <Button type="submit" className="w-full">
                  View fleet
                  <ChevronRight className="size-4" />
                </Button>
              </form>
              <div className="pt-1 text-center">
                <Link
                  to="/"
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  Return to console
                </Link>
              </div>
            </Card>
          </div>
        )}
      </main>
    </div>
  );
}

function Dashboard({
  token,
  session,
  reset,
  signOut,
}: {
  token: string;
  session: boolean;
  reset: (message: string) => void;
  signOut: () => void;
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
        read<Overview>("overview", token, signal),
        read<Pool[]>("hosts", token, signal),
      ]),
  });
  const logs = useQuery({
    ...common,
    queryKey: ["logs", id, search],
    enabled: !!fleet.data && !paused,
    queryFn: ({ signal }) => read<LogLine[]>("logs?" + search, token, signal),
  });
  const denied = [fleet.error, logs.error].find(
    (e) => e instanceof ApiError && [401, 403, 503].includes(e.status),
  );
  useEffect(() => {
    if (denied) reset(denied.message);
    else if (fleet.data && !session) sessionStorage.setItem(storage, token);
  }, [denied, fleet.data, session, token, reset]);
  if (denied) return null;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Fleet overview
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground font-mono">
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
          <Button variant="ghost" size="sm" onClick={signOut}>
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
      {/* 3-Column Tactile Crimson Bento (matching OpenCode / Vein Cloud Overview) */}
      <section className="grid gap-4 lg:grid-cols-3">
        {/* Card 1: Fleet health & pool capacity */}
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

        {/* Card 2: Quorum & Litestream durability */}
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

        {/* Card 3: Traffic & reliability */}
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

      {/* Pool hosts table */}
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

      {/* Quorum, leases & cells table */}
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

      {/* Collapsible failover & audit history */}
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
