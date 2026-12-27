import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Activity, RefreshCw, Pause, Play, LogOut } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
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
import type { LogLine, Overview, Pool, Runtime } from "../../../control-plane/ops-types";

const storage = "vein-ops-token";
const date = (t?: string | number | null) => (t ? new Date(t).toLocaleString() : "—");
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
const options = (values: string[]) => values.map((value) => ({ value, label: value }));

async function read<T>(path: string, token: string, signal: AbortSignal): Promise<T> {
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
    <main className="mx-auto max-w-[1560px] space-y-6 p-4 sm:p-8">
      <div className="flex items-center gap-3 border-b pb-4">
        <Activity className="text-primary" />
        <Link to="/" className="font-semibold">
          Vein Cloud
        </Link>
        <Badge variant="outline">Internal operations</Badge>
      </div>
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
        <Card className="mx-auto mt-[14vh] max-w-md space-y-5 p-7">
          <h1 className="text-2xl font-semibold tracking-tight">Fleet access</h1>
          <p className="text-sm text-muted-foreground">
            Use your operator token to view fleet health and logs in this tab.
          </p>
          {denied && (
            <p role="alert" className="text-sm text-rose-300">
              {denied}
            </p>
          )}
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const value = String(new FormData(e.currentTarget).get("key")).trim();
              if (value) {
                setAttempt((a) => a + 1);
                setCredential(value);
              }
            }}
          >
            <label className="grid gap-2 text-sm">
              Operator token
              <Input name="key" type="password" autoComplete="off" required />
            </label>
            <Button type="submit" className="w-full">
              View fleet
            </Button>
          </form>
          <Link to="/" className="text-sm text-muted-foreground hover:text-foreground">
            Return to console
          </Link>
        </Card>
      )}
    </main>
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
    const timer = setTimeout(() => setSearch(new URLSearchParams(filters).toString()), 250);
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
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto">
          <h1 className="text-2xl font-semibold tracking-tight">Fleet overview</h1>
          <p className="text-xs text-muted-foreground">
            {fleet.data
              ? "Updated " + date(fleet.dataUpdatedAt)
              : fleet.isFetching
                ? "Connecting…"
                : "No data"}
          </p>
        </div>
        <Select
          ariaLabel="Auto-refresh"
          className="w-24"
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
          onClick={() => {
            void fleet.refetch();
            if (!paused && fleet.data) void logs.refetch();
          }}
        >
          <RefreshCw className={fleet.isFetching ? "animate-spin" : ""} />
          Refresh
        </Button>
        <Button variant="ghost" onClick={signOut}>
          <LogOut />
          Sign out
        </Button>
      </div>
      {(fleet.error || logs.error) && (
        <p role="alert" className="text-amber-300">
          Refresh failed. Displayed data may be stale.
        </p>
      )}
      {fleet.data && <Fleet overview={fleet.data[0]} hosts={fleet.data[1]} />}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 p-4">
          <h2 className="mr-auto font-semibold">Live logs</h2>
          {(["level", "component"] as const).map((field) => (
            <Select
              key={field}
              ariaLabel={field}
              className="w-40"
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
              className="w-40"
              value={filters[field]}
              onChange={(e) => setFilters({ ...filters, [field]: e.target.value })}
            />
          ))}
          <Button variant="outline" onClick={() => setPaused(!paused)}>
            {paused ? (
              <>
                <Play />
                Resume
              </>
            ) : (
              <>
                <Pause />
                Pause
              </>
            )}
          </Button>
        </div>
        <div className="max-h-96 overflow-auto border-t bg-background p-4 font-mono text-xs leading-6 whitespace-pre">
          {logs.data?.length
            ? logs.data.map((e, i) => (
                <div key={i} className="w-max hover:bg-muted">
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
                  {[e.component.padEnd(14), e.host, e.tenantId ?? "—", e.message].join("  ")}
                </div>
              ))
            : logs.isFetching
              ? "Loading…"
              : "No matching entries"}
        </div>
      </Card>
    </>
  );
}

function Grid({ columns, rows }: { columns: string[]; rows: ReactNode[][] }) {
  return (
    <Table className="whitespace-nowrap tabular-nums">
      <TableHeader>
        <TableRow>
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
            <TableCell colSpan={columns.length}>No records</TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}
function Meter({ value, title }: { value: number; title: string }) {
  if (!Number.isFinite(value)) return <>—</>;
  return (
    <div title={title} className="flex items-center gap-2 text-xs">
      <svg viewBox="0 0 100 8" className="w-16 rounded bg-muted" aria-hidden>
        <rect
          width={Math.min(100, value * 100)}
          height="8"
          className={value > 0.85 ? "fill-amber-400" : "fill-emerald-400"}
        />
      </svg>
      {Math.round(value * 100)}%
    </div>
  );
}
function poolRow(h: Pool) {
  const status = (
    <Badge variant={h.status === "healthy" ? "success" : "destructive"}>{h.status}</Badge>
  );
  if (h.status === "unreachable") return [h.host, null, null, null, null, null, null, status];
  return [
    <div title={"RSS " + bytes(h.rss) + " · heap " + bytes(h.heap) + " · FDs " + (h.fds ?? "—")}>
      {h.host}
      <div className="text-xs text-muted-foreground">{h.hostname}</div>
    </div>,
    h.region,
    <Meter value={h.load[0] / h.cores} title={h.load.map((n) => n.toFixed(2)).join(" / ")} />,
    <Meter value={1 - h.free / h.total} title={bytes(h.free) + " free of " + bytes(h.total)} />,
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
function Cells({ rows }: { rows: { cell: Overview["cells"][number]; runtime?: Runtime }[] }) {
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
        c.archived ? "archived" : r ? r.state + " / " + (r.pid ?? "—") : "unknown",
        bytes(r?.dbBytes) + " / " + bytes(r?.walBytes),
        r ? (
          <Badge variant={r.replicating ? "secondary" : "destructive"}>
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
export function Fleet({ overview: o, hosts }: { overview: Overview; hosts: Pool[] }) {
  const index = new Map<string, Runtime>();
  for (const h of hosts)
    if (h.status !== "unreachable")
      for (const c of h.cells) index.set([h.host, c.tenantId, c.epoch].join("/"), c);
  const rows = o.cells.map((cell) => ({
    cell,
    runtime: index.get([cell.host, cell.tenant, cell.epoch].join("/")),
  }));
  const live = rows.filter(({ cell }) => !cell.archived);
  const backed = live.filter(
    ({ runtime: r }) =>
      r?.replicating && r.lastSnapshot && r.lagSeconds != null && r.lagSeconds <= 120,
  ).length;
  const reachable = o.voters.filter((v) => v.reachable).length;
  const degraded =
    o.pools.degraded ||
    reachable !== o.voters.length ||
    backed < live.length ||
    live.some(({ cell }) => !cell.expires);
  const metrics = [
    ["Fleet health", degraded ? "Degraded" : o.voters.length ? "Healthy" : "Unverified"],
    ["Pool hosts", o.pools.healthy + " / " + o.pools.total],
    ["Active cells", o.active],
    ["Quorum voters", reachable + " / " + o.voters.length],
    ["Active leases", o.leases.active],
    ["Litestream backups", backed + " / " + live.length],
    [
      "HTTP 5xx rate",
      o.traffic.requests ? ((100 * o.traffic.errors) / o.traffic.requests).toFixed(2) + "%" : "—",
    ],
  ] as const;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        {metrics.map(([label, value]) => (
          <Card key={label} className="p-4">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div
              className={
                "mt-2 text-xl font-semibold tabular-nums " +
                (value === "Degraded"
                  ? "text-amber-300"
                  : value === "Healthy"
                    ? "text-emerald-300"
                    : "")
              }
            >
              {value}
            </div>
          </Card>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {o.tenants} tenants · {o.archived} archived · Last 24h: {o.usage.runs} runs, {o.usage.steps}{" "}
        steps, {bytes(Number(o.usage.egress))} egress · {o.traffic.errors} errors /{" "}
        {o.traffic.requests} requests since process start across reporting hosts and this controller
      </p>
      <Card className="overflow-hidden">
        <h2 className="p-4 font-semibold">Pool hosts</h2>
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
        <div className="flex flex-wrap items-center gap-3 p-4">
          <h2 className="mr-auto font-semibold">Quorum, leases &amp; cells</h2>
          {o.voters.map((v) => (
            <Badge key={v.id} variant={v.reachable ? "secondary" : "destructive"}>
              Voter {v.id} ·{" "}
              {v.reachable
                ? v.live + "/" + v.votes + " live votes · " + v.epochs + " distinct epochs"
                : "unreachable"}
            </Badge>
          ))}
        </div>
        <Cells rows={rows} />
        <p className="border-t p-4 text-xs text-muted-foreground">
          Backups count running sidecars with a snapshot and at most two minutes of estimated lag.
          Lag compares local DB and WAL modification times with the latest LTX write. PID identifies
          the launcher on systemd hosts.
        </p>
      </Card>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">
          Recent failovers and audit activity
        </summary>
        <pre className="mt-3 overflow-auto text-xs">
          {[
            "Promotions",
            ...o.failovers.map((e) => date(e.at) + "  " + e.tenant),
            "",
            "Audit",
            ...o.audit.map((e) => date(e.at) + "  " + e.action),
          ].join("\n")}
        </pre>
      </details>
    </>
  );
}
