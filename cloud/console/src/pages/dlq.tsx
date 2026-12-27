import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Ban, RefreshCw, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { DataTable, type DataColumnDef } from "@/components/data-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status-badge";
import type { RunItem } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import { formatDateTime, formatDuration, runDurationMs } from "@/lib/utils";

interface BulkPreview {
  action: "replay-failed" | "cancel-fn";
  env: string;
  functionId: string;
  affectedRuns: number;
  confirmation: string;
  snapshot: unknown;
}

export function DlqPage({ embedded = false }: { embedded?: boolean }) {
  const { selectedTenant, tenantApi } = useCloud();
  const [functionId, setFunctionId] = useState("");
  const [env, setEnv] = useState("prod");
  const [applied, setApplied] = useState({ functionId: "", env: "prod" });
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [busy, setBusy] = useState(false);

  const dlqQuery = useQuery({
    queryKey: ["tenant-dlq", selectedTenant?.id, applied],
    queryFn: () =>
      tenantApi<{ data: RunItem[]; nextCursor?: string }>(
        selectedTenant!.id,
        "dlq",
        applied,
      ),
    enabled: Boolean(selectedTenant),
    retry: false,
  });

  const columns: DataColumnDef<RunItem>[] = useMemo(
    () => [
      {
        accessorKey: "functionId",
        header: "Function",
        cell: ({ row }) => (
          <div>
            <div className="font-medium">{row.original.functionId}</div>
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
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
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
    ],
    [],
  );

  async function startBulk(action: "replay-failed" | "cancel-fn") {
    if (!selectedTenant) return;
    const scope = { env: env.trim(), functionId: functionId.trim() };
    if (!scope.env || !scope.functionId) {
      toast.error("Enter an exact function ID and environment first.");
      return;
    }
    setBusy(true);
    try {
      const res = await tenantApi<{
        affectedRuns: number;
        confirmation: string;
        snapshot: unknown;
      }>(selectedTenant.id, `bulk/${action}`, { ...scope, dryRun: true });
      if (!res.affectedRuns) {
        toast.info("No eligible runs.");
        return;
      }
      setPreview({ action, ...scope, ...res });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Dry run failed");
    } finally {
      setBusy(false);
    }
  }

  async function confirmBulk() {
    if (!selectedTenant || !preview) return;
    setBusy(true);
    try {
      const res = await tenantApi<{
        count: number;
        status: string;
        wakePending?: boolean;
      }>(selectedTenant.id, `bulk/${preview.action}`, {
        env: preview.env,
        functionId: preview.functionId,
        affectedRuns: preview.affectedRuns,
        confirmation: preview.confirmation,
        snapshot: preview.snapshot,
        dryRun: false,
      });
      setPreview(null);
      await dlqQuery.refetch();
      if (!res.wakePending) {
        toast.success(`${res.count} runs ${res.status}.`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk operation failed");
    } finally {
      setBusy(false);
    }
  }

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
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        {!embedded ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Dead letters &amp; bulk actions
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Preview up to 10,000 runs using an exact function ID and
              environment.
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Preview up to 10,000 runs using an exact function ID and
            environment.
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void dlqQuery.refetch()}
          >
            <RefreshCw
              className={`size-3.5 ${dlqQuery.isFetching ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void startBulk("replay-failed")}
          >
            <RotateCcw className="size-3.5" />
            Replay failed
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={busy}
            onClick={() => void startBulk("cancel-fn")}
          >
            <Ban className="size-3.5" />
            Cancel active
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="pt-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setApplied({ functionId: functionId.trim(), env: env.trim() });
            }}
            className="flex flex-wrap gap-3"
          >
            <Input
              className="flex-1 min-w-[220px]"
              placeholder="Exact function ID"
              value={functionId}
              onChange={(e) => setFunctionId(e.target.value)}
            />
            <Input
              className="w-44"
              placeholder="Environment"
              value={env}
              onChange={(e) => setEnv(e.target.value)}
            />
            <Button type="submit" size="sm">
              Apply
            </Button>
          </form>
        </CardContent>
      </Card>

      {dlqQuery.error && (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardContent className="flex items-center gap-3 py-4 text-sm text-amber-200">
            <AlertTriangle className="size-4 shrink-0 text-amber-400" />
            {dlqQuery.error.message}
          </CardContent>
        </Card>
      )}

      <DataTable
        data={dlqQuery.data?.data ?? []}
        columns={columns}
        emptyState={
          <Card className="border-dashed">
            <CardContent className="py-12 text-center text-sm text-muted-foreground">
              {dlqQuery.isLoading
                ? "Loading dead letters…"
                : "No dead-letter runs match this filter."}
            </CardContent>
          </Card>
        }
      />

      <Dialog open={Boolean(preview)} onOpenChange={(o) => !o && setPreview(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {preview?.action === "cancel-fn"
                ? "Cancel active runs"
                : "Replay failed runs"}
            </DialogTitle>
            <DialogDescription>
              <code>
                {preview?.env} / {preview?.functionId}
              </code>{" "}
              ·{" "}
              <strong className="text-foreground">
                {preview?.affectedRuns}
              </strong>{" "}
              eligible runs. The count is verified again on submit.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreview(null)}>
              Cancel
            </Button>
            <Button
              variant={
                preview?.action === "cancel-fn" ? "destructive" : "default"
              }
              onClick={confirmBulk}
              disabled={busy}
            >
              Confirm {preview?.affectedRuns}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
