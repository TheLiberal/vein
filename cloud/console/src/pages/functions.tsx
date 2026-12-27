import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Clock,
  Pause,
  Play,
  RefreshCw,
} from "lucide-react";
import { useState } from "react";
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
import { StatusBadge } from "@/components/ui/status-badge";
import type { FunctionItem } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import { formatDateTime } from "@/lib/utils";

export function FunctionsPage() {
  const { selectedTenant, tenantApi } = useCloud();
  const [busyId, setBusyId] = useState<string | null>(null);

  const fnQuery = useQuery({
    queryKey: ["tenant-functions", selectedTenant?.id],
    queryFn: () =>
      tenantApi<{ data: FunctionItem[] }>(selectedTenant!.id, "functions"),
    enabled: Boolean(selectedTenant),
    retry: false,
  });

  async function togglePause(f: FunctionItem) {
    if (!selectedTenant) return;
    setBusyId(`${f.env}:${f.id}`);
    try {
      await tenantApi(
        selectedTenant.id,
        `functions/${f.paused ? "unpause" : "pause"}`,
        { env: f.env, functionId: f.id },
      );
      toast.success(
        f.paused ? `Resumed ${f.name}.` : `Paused dispatch for ${f.name}.`,
      );
      await fnQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusyId(null);
    }
  }

  if (!selectedTenant) {
    return (
      <Card className="border-dashed">
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          Create a tenant in Overview first.
        </CardContent>
      </Card>
    );
  }

  const functions = fnQuery.data?.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Functions &amp; crons
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Registered workflow functions, triggers, and scheduled cron jobs for{" "}
            <span className="font-medium text-foreground">
              {selectedTenant.name}
            </span>
            .
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void fnQuery.refetch()}
        >
          <RefreshCw
            className={`size-3.5 ${fnQuery.isFetching ? "animate-spin" : ""}`}
          />
          Refresh
        </Button>
      </div>

      {fnQuery.error && (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardContent className="flex items-center gap-3 py-4 text-sm text-amber-200">
            <AlertTriangle className="size-4 shrink-0 text-amber-400" />
            {fnQuery.error.message}
          </CardContent>
        </Card>
      )}

      {functions.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {fnQuery.isLoading
              ? "Loading functions…"
              : "No synced functions found."}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {functions.map((f) => {
            const key = `${f.env}:${f.id}`;
            const grouped = Boolean(!f.paused && (f.debounce || f.batchEvents));
            return (
              <Card key={key}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <CardTitle className="truncate">{f.name}</CardTitle>
                        {f.paused && <StatusBadge status="Paused" />}
                      </div>
                      <CardDescription className="mt-1 font-mono text-[11px]">
                        {f.env} / {f.id}
                      </CardDescription>
                    </div>
                    {grouped ? (
                      <Badge variant="outline">Grouped runs</Badge>
                    ) : (
                      <Button
                        variant={f.paused ? "default" : "outline"}
                        size="xs"
                        disabled={busyId === key}
                        onClick={() => void togglePause(f)}
                      >
                        {f.paused ? (
                          <>
                            <Play className="size-3" />
                            Resume
                          </>
                        ) : (
                          <>
                            <Pause className="size-3" />
                            Pause
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 text-xs">
                  <div className="flex flex-wrap gap-1.5">
                    {f.triggers.map((t, i) => (
                      <Badge
                        key={i}
                        variant="secondary"
                        className="font-mono text-[11px]"
                      >
                        {t.event || t.cron}
                      </Badge>
                    ))}
                  </div>

                  {f.crons.length > 0 && (
                    <div className="space-y-1 rounded-lg border border-border/70 bg-background/50 p-2.5">
                      {f.crons.map((c, i) => (
                        <div
                          key={i}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="flex items-center gap-1.5 font-mono">
                            <Clock className="size-3 text-primary" />
                            {c.expression}
                          </span>
                          <span className="text-muted-foreground">
                            Next: {formatDateTime(c.nextFireMs)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {f.paused && (
                    <p className="text-amber-300">
                      Dispatch paused. New triggers still queue and timeouts
                      continue.
                    </p>
                  )}

                  <details className="rounded-lg border border-border/70 bg-background/40 p-2.5">
                    <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                      Scheduling &amp; retries
                    </summary>
                    <pre className="mt-2 overflow-x-auto text-[11px]">
                      {JSON.stringify(
                        {
                          concurrency: f.concurrency,
                          throttle: f.throttle,
                          debounce: f.debounce,
                          batchEvents: f.batchEvents,
                          rateLimit: f.rateLimit,
                          retries: f.retries,
                          hasOnFailure: f.hasOnFailure,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
