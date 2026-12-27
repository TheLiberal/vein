import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Clock,
  HelpCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { DataTable, type DataColumnDef } from "@/components/data-table";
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
import { Input, Label, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DlqPage } from "@/pages/dlq";
import type { RunItem, WaitDiagnosis } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import {
  eventContext,
  isEncryptedPayload,
  openPayload,
  sealPayload,
} from "@/lib/payload";
import { formatDateTime, formatDuration, runDurationMs } from "@/lib/utils";

const STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "QUEUED", label: "Queued" },
  { value: "RUNNING", label: "Running" },
  { value: "WAITING", label: "Waiting" },
  { value: "SLEEPING", label: "Sleeping" },
  { value: "DEBOUNCING", label: "Debouncing" },
  { value: "BATCHING", label: "Batching" },
  { value: "COMPLETED", label: "Completed" },
  { value: "FAILED", label: "Failed" },
  { value: "CANCELLED", label: "Cancelled" },
];

const QUICK_STATUSES = [
  { value: "", label: "All" },
  { value: "RUNNING", label: "Running" },
  { value: "FAILED", label: "Failed" },
  { value: "WAITING", label: "Waiting" },
  { value: "COMPLETED", label: "Completed" },
];

export function RunsRoutePage() {
  const search = useSearch({ strict: false }) as {
    status?: string;
    fn?: string;
    env?: string;
    q?: string;
    tab?: "all" | "dlq";
  };
  return (
    <RunsPage
      initialTab={search.tab ?? "all"}
      initialSearch={search}
    />
  );
}

export function DlqRoutePage() {
  return <RunsPage initialTab="dlq" />;
}

export function RunDetailRoutePage() {
  const { runId } = useParams({ strict: false }) as { runId?: string };
  const navigate = useNavigate();
  const { selectedTenant } = useCloud();
  if (!selectedTenant) {
    return (
      <Card className="border-dashed">
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Create an app in Overview first.
        </CardContent>
      </Card>
    );
  }
  return (
    <RunDetailView
      tenantId={selectedTenant.id}
      runId={runId ?? ""}
      onBack={() => void navigate({ to: "/runs" })}
      onSelectRun={(id) =>
        void navigate({ to: "/runs/$runId", params: { runId: id } })
      }
    />
  );
}

export function RunsPage({
  initialRunId,
  initialTab = "all",
  initialSearch,
}: {
  initialRunId?: string;
  initialTab?: "all" | "dlq";
  initialSearch?: {
    status?: string;
    fn?: string;
    env?: string;
    q?: string;
  };
}) {
  const navigate = useNavigate();
  const { selectedTenant, tenantApi, advancedMode } = useCloud();
  const [activeTab, setActiveTab] = useState<"all" | "dlq">(initialTab);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialRunId ?? null,
  );
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(advancedMode);

  // Filter draft & applied state (synced with URL search params)
  const [status, setStatus] = useState(initialSearch?.status ?? "");
  const [fnId, setFnId] = useState(initialSearch?.fn ?? "");
  const [env, setEnv] = useState(initialSearch?.env ?? "");
  const [query, setQuery] = useState(initialSearch?.q ?? "");
  const [minMs, setMinMs] = useState("");
  const [errorFilter, setErrorFilter] = useState("");

  const [applied, setApplied] = useState({
    status: initialSearch?.status ?? "",
    functionId: initialSearch?.fn ?? "",
    env: initialSearch?.env ?? "",
    query: initialSearch?.q ?? "",
  });
  const [extraRuns, setExtraRuns] = useState<RunItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    setSelectedRunId(initialRunId ?? null);
    setExtraRuns([]);
    setNextCursor(undefined);
  }, [selectedTenant?.id, initialRunId]);

  const runsQuery = useQuery({
    queryKey: ["tenant-runs", selectedTenant?.id, applied],
    queryFn: async () => {
      const res = await tenantApi<{ data: RunItem[]; nextCursor?: string }>(
        selectedTenant!.id,
        "runs",
        applied,
      );
      setExtraRuns([]);
      setNextCursor(res.nextCursor);
      return res;
    },
    enabled: Boolean(selectedTenant) && !selectedRunId,
    retry: false,
  });

  const allRuns = useMemo(() => {
    const base = [...(runsQuery.data?.data ?? []), ...extraRuns];
    const minVal = Number(minMs) || 0;
    const errLower = errorFilter.trim().toLowerCase();
    return base.filter((r) => {
      if (runDurationMs(r) < minVal) return false;
      if (
        errLower &&
        !JSON.stringify(r.error ?? "")
          .toLowerCase()
          .includes(errLower)
      ) {
        return false;
      }
      return true;
    });
  }, [runsQuery.data?.data, extraRuns, minMs, errorFilter]);

  async function loadMore() {
    if (!selectedTenant || !nextCursor) return;
    setLoadingMore(true);
    try {
      const res = await tenantApi<{ data: RunItem[]; nextCursor?: string }>(
        selectedTenant.id,
        "runs",
        { ...applied, cursor: nextCursor },
      );
      setExtraRuns((prev) => [...prev, ...res.data]);
      setNextCursor(res.nextCursor);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load more");
    } finally {
      setLoadingMore(false);
    }
  }

  const columns: DataColumnDef<RunItem>[] = useMemo(
    () => [
      {
        accessorKey: "functionId",
        header: "Function",
        cell: ({ row }) => (
          <div className="min-w-0">
            <div className="font-medium text-foreground truncate">
              {row.original.functionId}
            </div>
            <code className="text-[11px] text-muted-foreground">
              {row.original.id}
            </code>
          </div>
        ),
      },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        accessorKey: "env",
        header: "Env",
        cell: ({ row }) => (
          <Badge variant="outline" className="font-mono text-[10px]">
            {row.original.env}
          </Badge>
        ),
      },
      {
        id: "duration",
        header: "Duration",
        accessorFn: (r) => runDurationMs(r),
        cell: ({ row }) => (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {formatDuration(runDurationMs(row.original))}
          </span>
        ),
      },
      {
        accessorKey: "createdAtMs",
        header: "Created",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDateTime(row.original.createdAtMs)}
          </span>
        ),
      },
      {
        id: "open",
        header: "",
        enableSorting: false,
        cell: () => (
          <ChevronRight className="size-4 text-muted-foreground ml-auto" />
        ),
      },
    ],
    [],
  );

  if (!selectedTenant) {
    return (
      <Card className="border-dashed">
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Create an app in Overview first.
        </CardContent>
      </Card>
    );
  }

  if (selectedRunId) {
    return (
      <RunDetailView
        tenantId={selectedTenant.id}
        runId={selectedRunId}
        onBack={() => setSelectedRunId(null)}
        onSelectRun={setSelectedRunId}
      />
    );
  }

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    const next = {
      status,
      functionId: fnId.trim(),
      env: env.trim(),
      query: query.trim(),
    };
    setApplied(next);
    void navigate({
      to: "/runs",
      search: {
        status: next.status || undefined,
        fn: next.functionId || undefined,
        env: next.env || undefined,
        q: next.query || undefined,
        tab: activeTab === "dlq" ? "dlq" : undefined,
      },
      replace: true,
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Runs</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Durable workflow executions for{" "}
            <span className="font-medium text-foreground">
              {selectedTenant.name}
            </span>
            .
          </p>
        </div>
        {activeTab === "all" && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runsQuery.refetch()}
            disabled={runsQuery.isFetching}
          >
            <RefreshCw
              className={`size-3.5 ${runsQuery.isFetching ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        )}
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(v) => {
          const nextTab = v as "all" | "dlq";
          setActiveTab(nextTab);
          void navigate({
            to: "/runs",
            search: (prev: Record<string, unknown>) => ({
              ...prev,
              tab: nextTab === "dlq" ? "dlq" : undefined,
            }),
            replace: true,
          });
        }}
      >
        <TabsList>
          <TabsTrigger value="all">All runs</TabsTrigger>
          <TabsTrigger value="dlq">Failed &amp; bulk actions</TabsTrigger>
        </TabsList>

        <TabsContent value="dlq">
          <DlqPage embedded />
        </TabsContent>

        <TabsContent value="all" className="space-y-4">
          {/* Clean primary filter bar: status pills + search + Advanced Filters toggle */}
          <Card>
            <CardContent className="pt-4 pb-4 space-y-3">
              <form
                onSubmit={applyFilters}
                className="flex flex-wrap items-center gap-2.5"
              >
                <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background/60 p-1">
                  {QUICK_STATUSES.map((s) => (
                    <button
                      key={s.value || "all"}
                      type="button"
                      onClick={() => {
                        setStatus(s.value);
                        setApplied((prev) => ({ ...prev, status: s.value }));
                        void navigate({
                          to: "/runs",
                          search: (prev: Record<string, unknown>) => ({
                            ...prev,
                            status: s.value || undefined,
                          }),
                          replace: true,
                        });
                      }}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                        status === s.value
                          ? "bg-primary/15 text-foreground border border-primary/30"
                          : "text-muted-foreground hover:text-foreground border border-transparent"
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>

                <div className="relative flex-1 min-w-[200px]">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                  <Input
                    className="pl-8 h-9"
                    placeholder="Search function or payload…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>

                <Button
                  type="button"
                  variant={showAdvancedFilters ? "secondary" : "outline"}
                  size="sm"
                  onClick={() => setShowAdvancedFilters((v) => !v)}
                >
                  <SlidersHorizontal className="size-3.5" />
                  Filters
                </Button>

                <Button type="submit" size="sm">
                  Apply
                </Button>
              </form>

              {showAdvancedFilters && (
                <div className="grid gap-2.5 pt-2 border-t border-border/70 sm:grid-cols-2 lg:grid-cols-5">
                  <Select
                    ariaLabel="All statuses"
                    value={status}
                    onValueChange={setStatus}
                    options={STATUS_OPTIONS}
                  />
                  <Input
                    placeholder="Function ID"
                    value={fnId}
                    onChange={(e) => setFnId(e.target.value)}
                  />
                  <Input
                    placeholder="Environment"
                    value={env}
                    onChange={(e) => setEnv(e.target.value)}
                  />
                  <Input
                    type="number"
                    placeholder="Min duration (ms)"
                    value={minMs}
                    onChange={(e) => setMinMs(e.target.value)}
                  />
                  <Input
                    placeholder="Error contains"
                    value={errorFilter}
                    onChange={(e) => setErrorFilter(e.target.value)}
                  />
                </div>
              )}
            </CardContent>
          </Card>

          {runsQuery.error && (
            <Card className="border-amber-500/30 bg-amber-500/5">
              <CardContent className="flex items-center gap-3 py-4 text-sm text-amber-200">
                <AlertTriangle className="size-4 shrink-0 text-amber-400" />
                {runsQuery.error.message}
              </CardContent>
            </Card>
          )}

          <DataTable
            data={allRuns}
            columns={columns}
            onRowClick={(r) =>
              void navigate({ to: "/runs/$runId", params: { runId: r.id } })
            }
            emptyState={
              <Card className="border-dashed">
                <CardContent className="py-12 text-center text-sm text-muted-foreground">
                  {runsQuery.isLoading
                    ? "Loading runs…"
                    : "No matching runs found."}
                </CardContent>
              </Card>
            }
          />

          {nextCursor && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                onClick={loadMore}
                disabled={loadingMore}
              >
                {loadingMore ? "Loading…" : "Load older runs"}
              </Button>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function RunLogs({
  tenantId,
  runId,
  steps,
}: {
  tenantId: string;
  runId: string;
  steps: string[];
}) {
  const { tenantApi } = useCloud();
  const [stepId, setStep] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const cursor = history.at(-1);
  const query = useQuery({
    queryKey: ["tenant-logs", tenantId, runId, stepId, cursor],
    queryFn: () =>
      tenantApi<{
        logs: {
          id: string;
          ts: number;
          level: string;
          message: string;
          stepId: string | null;
          meta: unknown;
        }[];
        total: number;
        truncated: boolean;
        nextCursor: string | null;
      }>(tenantId, `runs/${runId}/logs`, { stepId, cursor }),
    retry: false,
  });
  const page = query.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Function logs</CardTitle>
        <div className="flex items-center gap-2">
          <Select
            ariaLabel="Filter by step"
            value={stepId}
            onValueChange={(id) => {
              setStep(id);
              setHistory([]);
            }}
            options={[
              { value: "", label: "All steps" },
              ...steps.map((value) => ({ value, label: value })),
            ]}
          />
          <Button variant="outline" size="sm" onClick={() => query.refetch()}>
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.isLoading && <p>Loading logs…</p>}
        {query.isError && <p role="alert">Couldn’t load logs.</p>}
        {page?.truncated && (
          <p>
            Some logs were dropped because storage or capture limits were
            reached.
          </p>
        )}
        {page?.logs.length === 0 && <p>No logs for this selection.</p>}
        {page?.logs.map((entry) => (
          <div className="border-b pb-2 text-xs" key={entry.id}>
            <div className="text-muted-foreground">
              {formatDateTime(entry.ts)} · {entry.level} ·{" "}
              {entry.stepId ?? "Function"}
            </div>
            <pre className="whitespace-pre-wrap break-all">{entry.message}</pre>
            {entry.meta != null && (
              <pre className="whitespace-pre-wrap break-all">
                {JSON.stringify(entry.meta)}
              </pre>
            )}
          </div>
        ))}
        {page && (
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!cursor}
              onClick={() => setHistory(history.slice(0, -1))}
            >
              Previous
            </Button>
            <span className="text-xs">
              Page {history.length + 1} · {page.total} entries
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={!page.nextCursor}
              onClick={() =>
                page.nextCursor && setHistory([...history, page.nextCursor])
              }
            >
              Next
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function RunDetailView({
  tenantId,
  runId,
  onBack,
  onSelectRun,
}: {
  tenantId: string;
  runId: string;
  onBack: () => void;
  onSelectRun: (id: string) => void;
}) {
  const { tenantApi, payloadKey, setDecryptDialogOpen } = useCloud();
  const queryClient = useQueryClient();
  const [replayOpen, setReplayOpen] = useState(false);
  const [diagnosis, setDiagnosis] = useState<WaitDiagnosis | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeJson, setResumeJson] = useState('{"approved": true}');
  const [stepReplay, setStepReplay] = useState<{
    stepId: string;
    json: string;
    encrypted: boolean;
  } | null>(null);
  const [decodedSteps, setDecodedSteps] = useState<
    Record<string, { value?: unknown; error?: string; encrypted?: boolean }>
  >({});
  const [busy, setBusy] = useState(false);

  const runQuery = useQuery({
    queryKey: ["tenant-run", tenantId, runId],
    queryFn: () => tenantApi<RunItem>(tenantId, `runs/${runId}`),
    retry: false,
  });

  const run = runQuery.data;

  // Decode encrypted step payloads whenever run or payloadKey changes
  useEffect(() => {
    if (!run?.steps) {
      setDecodedSteps({});
      return;
    }
    let cancelled = false;
    (async () => {
      const next: Record<
        string,
        { value?: unknown; error?: string; encrypted?: boolean }
      > = {};
      for (const [key, s] of Object.entries(run.steps ?? {})) {
        const aad = ["step.data", run.functionId, run.id, key];
        const dataObj = s.data as Record<string, unknown> | undefined;
        const nestedEnc = isEncryptedPayload(dataObj?.data);
        const directEnc = isEncryptedPayload(s.data);
        try {
          if (nestedEnc && dataObj) {
            if (!payloadKey) {
              next[key] = {
                error: "Encrypted payload",
                encrypted: true,
              };
            } else {
              const dec = await openPayload(
                payloadKey,
                dataObj.data as any,
                eventContext(dataObj as { name: string; id: string }),
              );
              next[key] = { value: { ...dataObj, data: dec }, encrypted: true };
            }
          } else if (directEnc) {
            if (!payloadKey) {
              next[key] = {
                error: "Encrypted payload",
                encrypted: true,
              };
            } else {
              next[key] = {
                value: await openPayload(payloadKey, s.data as any, aad),
                encrypted: true,
              };
            }
          } else {
            next[key] = { value: s.error ?? s.data, encrypted: false };
          }
        } catch {
          next[key] = {
            error: "Cannot authenticate payload. Check the key and identity.",
            encrypted: true,
          };
        }
      }
      if (!cancelled) setDecodedSteps(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [run, payloadKey]);

  async function onDiagnose() {
    setDiagnosing(true);
    try {
      const d = await tenantApi<WaitDiagnosis>(tenantId, `runs/${runId}/why`);
      setDiagnosis(d);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Diagnosis failed");
    } finally {
      setDiagnosing(false);
    }
  }

  async function onReplayRun() {
    if (!run) return;
    setBusy(true);
    try {
      await tenantApi(tenantId, `runs/${runId}/replay`, {
        endedAtMs: run.endedAtMs,
      });
      setReplayOpen(false);
      toast.success("Run queued for replay.");
      await queryClient.invalidateQueries({
        queryKey: ["tenant-run", tenantId, runId],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Replay failed");
    } finally {
      setBusy(false);
    }
  }

  async function onReplayStep(e: FormEvent) {
    e.preventDefault();
    if (!run || !stepReplay) return;
    setBusy(true);
    try {
      const parsed = JSON.parse(stepReplay.json);
      const aad = ["step.data", run.functionId, run.id, stepReplay.stepId];
      const payload =
        stepReplay.encrypted && payloadKey
          ? await sealPayload(payloadKey, parsed, aad)
          : parsed;
      await tenantApi(tenantId, `runs/${runId}/step`, {
        stepId: stepReplay.stepId,
        endedAtMs: run.endedAtMs,
        data: payload,
      });
      setStepReplay(null);
      toast.success(`Replaying from step ${stepReplay.stepId}.`);
      await queryClient.invalidateQueries({
        queryKey: ["tenant-run", tenantId, runId],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Step replay failed");
    } finally {
      setBusy(false);
    }
  }

  async function onResumeWait(e: FormEvent) {
    e.preventDefault();
    if (!diagnosis?.wait) return;
    setBusy(true);
    try {
      const event = {
        id: crypto.randomUUID(),
        name: diagnosis.wait.name,
        env: diagnosis.env,
        data: JSON.parse(resumeJson),
      };
      if (payloadKey) {
        event.data = await sealPayload(
          payloadKey,
          event.data,
          eventContext(event),
        );
      }
      await tenantApi(tenantId, "events/send", event);
      setResumeOpen(false);
      toast.success("Resume event sent.");
      await queryClient.invalidateQueries({
        queryKey: ["tenant-run", tenantId, runId],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send event");
    } finally {
      setBusy(false);
    }
  }

  if (runQuery.isLoading) {
    return (
      <div className="py-12 text-center text-sm text-muted-foreground">
        Loading run details…
      </div>
    );
  }

  if (runQuery.error || !run) {
    return (
      <div className="space-y-4">
        <Button variant="outline" size="sm" onClick={onBack}>
          <ArrowLeft className="size-4" />
          Back to runs
        </Button>
        <Card className="border-destructive/30">
          <CardContent className="py-6 text-sm text-red-300">
            {runQuery.error?.message ?? "Run not found."}
          </CardContent>
        </Card>
      </div>
    );
  }

  const trace = run.stepTelemetry ?? [];
  const traceStart = trace.reduce(
    (a, t) => Math.min(a, t.startedAtMs),
    run.startedAtMs || Infinity,
  );
  const traceEnd = trace.reduce(
    (a, t) => Math.max(a, t.endedAtMs),
    run.endedAtMs || 0,
  );
  const totalSpan = Math.max(1, traceEnd - traceStart);

  const canDiagnose = [
    "WAITING",
    "SLEEPING",
    "QUEUED",
    "BATCHING",
    "DEBOUNCING",
  ].includes(run.status);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Button variant="outline" size="sm" onClick={onBack}>
            <ArrowLeft className="size-4" />
            Runs
          </Button>
          <div className="min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-xl font-semibold tracking-tight truncate">
                {run.functionId}
              </h1>
              <StatusBadge status={run.status} />
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground font-mono">
              <span>{run.id}</span>
              <span>·</span>
              <span>{formatDuration(runDurationMs(run))}</span>
              <span>·</span>
              <span>attempt {run.attempt + 1}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {canDiagnose && (
            <Button
              variant="outline"
              size="sm"
              onClick={onDiagnose}
              disabled={diagnosing}
            >
              <HelpCircle className="size-3.5" />
              Why waiting?
            </Button>
          )}
          {run.endedAtMs && !run.parentRunId && (
            <Button size="sm" onClick={() => setReplayOpen(true)}>
              <RotateCcw className="size-3.5" />
              Replay run
            </Button>
          )}
        </div>
      </div>

      {/* Lineage */}
      {(run.parentRunId || (run.childRunIds && run.childRunIds.length > 0)) && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle>Run lineage</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2 text-xs">
            {run.parentRunId && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => onSelectRun(run.parentRunId!)}
              >
                {run.isFailureHandler ? "onFailure for" : "Parent"}:{" "}
                <code>{run.parentRunId}</code>
              </Button>
            )}
            {(run.childRunIds ?? []).map((child) => (
              <Button
                key={child}
                variant="secondary"
                size="xs"
                onClick={() => onSelectRun(child)}
              >
                Child: <code>{child}</code>
              </Button>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Wait diagnosis */}
      {diagnosis && (
        <Card className="border-amber-500/30">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="size-4 text-amber-400" />
              Wait diagnosis
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {diagnosis.paused && (
              <p className="text-amber-300">Function dispatch is paused.</p>
            )}
            {diagnosis.wait && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/60 p-3">
                <div className="text-xs space-y-1">
                  <div className="font-medium text-foreground">
                    Waiting for event <code>{diagnosis.wait.name}</code>
                  </div>
                  <div className="text-muted-foreground">
                    Filter: <code>{diagnosis.wait.filter || "any payload"}</code>{" "}
                    · expires {formatDateTime(diagnosis.wait.expiresAtMs)}
                  </div>
                </div>
                <Button size="xs" onClick={() => setResumeOpen(true)}>
                  <Send className="size-3.5" />
                  Approve / resume
                </Button>
              </div>
            )}
            {diagnosis.child && (
              <p className="text-xs text-muted-foreground">
                Waiting for child run{" "}
                <button
                  type="button"
                  className="text-primary underline"
                  onClick={() => onSelectRun(diagnosis.child!)}
                >
                  {diagnosis.child}
                </button>
              </p>
            )}
            {diagnosis.throttleResetMs && (
              <p className="text-xs text-muted-foreground">
                Throttle resets {formatDateTime(diagnosis.throttleResetMs)}
              </p>
            )}
            {diagnosis.blocking.map((b, i) => (
              <div
                key={i}
                className="rounded-lg border border-border bg-background/60 p-3 text-xs space-y-1"
              >
                <div className="font-medium">
                  {b.rule} · {b.key ?? "all keys"} · limit {b.limit}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {b.holders.map((h) => (
                    <Button
                      key={h}
                      variant="ghost"
                      size="xs"
                      onClick={() => onSelectRun(h)}
                    >
                      <code>{h}</code>
                    </Button>
                  ))}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Error */}
      {run.error != null && (
        <Card className="border-destructive/30">
          <CardHeader className="pb-2">
            <CardTitle className="text-red-400">Error &amp; cause</CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="overflow-x-auto rounded-lg border border-destructive/20 bg-background/80 p-3 text-xs text-red-200">
              {JSON.stringify(run.error, null, 2)}
            </pre>
          </CardContent>
        </Card>
      )}

      {/* Step waterfall */}
      <Card>
        <CardHeader>
          <CardTitle>Step waterfall</CardTitle>
          <CardDescription>
            Execution timeline across memoized steps and retries.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {trace.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No step timings recorded.
            </p>
          ) : (
            trace.map((t, idx) => {
              const leftPct = Math.min(
                98,
                Math.max(0, ((t.startedAtMs - traceStart) / totalSpan) * 100),
              );
              const widthPct = Math.max(
                1.5,
                Math.min(100 - leftPct, (t.durationMs / totalSpan) * 100),
              );
              return (
                <div key={`${t.id}-${idx}`} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-medium truncate">
                        {t.name || t.id}
                      </span>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {t.op}
                      </Badge>
                      <span className="text-muted-foreground">
                        attempt {t.attempt + 1}
                      </span>
                    </div>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      {formatDuration(t.durationMs)}
                    </span>
                  </div>
                  <div className="h-2.5 w-full rounded-full bg-muted/70 overflow-hidden relative">
                    <div
                      className="absolute top-0 bottom-0 rounded-full bg-primary"
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    />
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      {/* Tabbed inspection: Step outputs / Output / Trigger */}
      <Tabs defaultValue="steps">
        <TabsList>
          <TabsTrigger value="steps">
            Step outputs ({Object.keys(run.steps ?? {}).length})
          </TabsTrigger>
          <TabsTrigger value="logs">Logs</TabsTrigger>
          <TabsTrigger value="output">Output</TabsTrigger>
          <TabsTrigger value="trigger">Trigger event</TabsTrigger>
        </TabsList>

        <TabsContent value="steps">
          {run.steps && Object.keys(run.steps).length > 0 ? (
            <div className="grid gap-3">
              {Object.entries(run.steps).map(([key, s]) => {
                const dec = decodedSteps[key];
                const isNested = isEncryptedPayload(
                  (s.data as Record<string, unknown> | undefined)?.data,
                );
                return (
                  <Card key={key}>
                    <CardHeader className="pb-2 flex-row items-center justify-between space-y-0">
                      <code className="text-xs font-medium text-foreground">
                        {key}
                      </code>
                      {!isNested &&
                        run.endedAtMs &&
                        !run.parentRunId &&
                        !dec?.error && (
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() =>
                              setStepReplay({
                                stepId: key,
                                json: JSON.stringify(
                                  dec?.value ?? null,
                                  null,
                                  2,
                                ),
                                encrypted: Boolean(dec?.encrypted),
                              })
                            }
                          >
                            <Play className="size-3" />
                            Replay from step
                          </Button>
                        )}
                    </CardHeader>
                    <CardContent>
                      {dec?.error ? (
                        <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
                          <span>{dec.error}</span>
                          {dec.encrypted && !payloadKey && (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => setDecryptDialogOpen(true)}
                            >
                              Unlock payload
                            </Button>
                          )}
                        </div>
                      ) : (
                        <pre className="overflow-x-auto rounded-lg border border-border bg-background/80 p-3 text-xs">
                          {JSON.stringify(
                            dec?.value ?? s.error ?? s.data,
                            null,
                            2,
                          )}
                        </pre>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          ) : (
            <Card className="border-dashed">
              <CardContent className="py-8 text-center text-xs text-muted-foreground">
                No memoized step outputs recorded.
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="logs">
          <RunLogs key={runId} tenantId={tenantId} runId={runId} steps={Object.keys(run.steps ?? {})} />
        </TabsContent>

        <TabsContent value="output">
          <Card>
            <CardContent className="pt-5">
              <pre className="overflow-x-auto rounded-lg border border-border bg-background/80 p-3 text-xs">
                {JSON.stringify(run.output ?? null, null, 2)}
              </pre>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="trigger">
          <Card>
            <CardContent className="pt-5">
              <pre className="overflow-x-auto rounded-lg border border-border bg-background/80 p-3 text-xs">
                {JSON.stringify(run.event ?? null, null, 2)}
              </pre>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Replay run dialog */}
      <Dialog open={replayOpen} onOpenChange={setReplayOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Replay this run?</DialogTitle>
            <DialogDescription>
              This clears memoized steps and re-executes the function. External
              side effects may repeat.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReplayOpen(false)}>
              Cancel
            </Button>
            <Button onClick={onReplayRun} disabled={busy}>
              Replay run
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Replay from step dialog */}
      <Dialog
        open={Boolean(stepReplay)}
        onOpenChange={(o) => !o && setStepReplay(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Replay from {stepReplay?.stepId}</DialogTitle>
            <DialogDescription>
              Replace this step result and discard all subsequent results. The
              same run ID is reused.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onReplayStep} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Replacement JSON</Label>
              <Textarea
                rows={7}
                value={stepReplay?.json ?? ""}
                onChange={(e) =>
                  setStepReplay((prev) =>
                    prev ? { ...prev, json: e.target.value } : null,
                  )
                }
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setStepReplay(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                Replace &amp; replay
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Resume wait dialog */}
      <Dialog open={resumeOpen} onOpenChange={setResumeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Approve / resume wait</DialogTitle>
            <DialogDescription>
              Send <code>{diagnosis?.wait?.name}</code> to{" "}
              <code>{diagnosis?.env}</code>.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onResumeWait} className="space-y-4">
            <div className="space-y-1.5">
              <Label>JSON data</Label>
              <Textarea
                rows={5}
                value={resumeJson}
                onChange={(e) => setResumeJson(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setResumeOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                Send event
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
