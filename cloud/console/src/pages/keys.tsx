import { Check, Copy, Key, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { DataTable, type DataColumnDef } from "@/components/data-table";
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
import { StatusBadge } from "@/components/ui/status-badge";
import type { ApiKey } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import { formatDateTime } from "@/lib/utils";

export function KeysPage({ embedded = false }: { embedded?: boolean }) {
  const { overview, selectedTenant, api, refreshOverview } = useCloud();
  const [createOpen, setCreateOpen] = useState(false);
  const [revokeKeyId, setRevokeKeyId] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const tenantKeys = useMemo(
    () =>
      (overview?.keys ?? []).filter((k) => k.tenant === selectedTenant?.id),
    [overview?.keys, selectedTenant?.id],
  );

  const columns: DataColumnDef<ApiKey>[] = useMemo(
    () => [
      {
        accessorKey: "id",
        header: "Key ID",
        cell: ({ row }) => (
          <code className="text-xs font-mono text-foreground">
            {row.original.id}
          </code>
        ),
      },
      {
        accessorKey: "revoked_at",
        header: "Status",
        cell: ({ row }) => (
          <StatusBadge
            status={row.original.revoked_at ? "Revoked" : "Active"}
          />
        ),
      },
      {
        id: "revokedAt",
        header: "Revoked",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground tabular-nums">
            {row.original.revoked_at
              ? formatDateTime(row.original.revoked_at)
              : "—"}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.revoked_at ? null : (
            <div className="flex justify-end">
              <Button
                variant="destructive"
                size="xs"
                onClick={() => setRevokeKeyId(row.original.id)}
              >
                <Trash2 className="size-3.5" />
                Revoke
              </Button>
            </div>
          ),
      },
    ],
    [],
  );

  async function onIssue() {
    if (!selectedTenant) return;
    setBusy(true);
    try {
      const res = await api<{ key: string }>("issue", { id: selectedTenant.id });
      setCreateOpen(false);
      setCreatedKey(res.key);
      await refreshOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to issue key");
    } finally {
      setBusy(false);
    }
  }

  async function onRevoke() {
    if (!selectedTenant || !revokeKeyId) return;
    setBusy(true);
    try {
      await api("revoke", { id: selectedTenant.id, keyId: revokeKeyId });
      setRevokeKeyId(null);
      toast.success("Key revoked.");
      await refreshOverview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke key");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        {!embedded ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">API keys</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Event ingestion keys scoped to{" "}
              <span className="font-medium text-foreground">
                {selectedTenant?.name ?? "your app"}
              </span>
              .
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Event ingestion keys scoped to{" "}
            <span className="font-medium text-foreground">
              {selectedTenant?.name ?? "your app"}
            </span>
            .
          </p>
        )}
        <Button disabled={!selectedTenant} onClick={() => setCreateOpen(true)}>
          <Plus className="size-4" />
          Create key
        </Button>
      </div>

      {!selectedTenant ? (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            Create an app in Overview first.
          </CardContent>
        </Card>
      ) : (
        <DataTable
          data={tenantKeys}
          columns={columns}
          emptyState={
            <Card className="border-dashed">
              <CardContent className="flex flex-col items-center py-12 text-center">
                <Key className="size-6 text-muted-foreground mb-2" />
                <p className="text-sm font-medium">No API keys yet</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Create an event key to start sending events to{" "}
                  <code>{selectedTenant.name}</code>.
                </p>
              </CardContent>
            </Card>
          }
        />
      )}

      {/* Issue confirmation */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create event key</DialogTitle>
            <DialogDescription>
              Allow event ingestion for{" "}
              <strong className="text-foreground">
                {selectedTenant?.name}
              </strong>
              . The secret value is only revealed once.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={onIssue} disabled={busy}>
              Create key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* One-time reveal dialog */}
      <Dialog
        open={Boolean(createdKey)}
        onOpenChange={(o) => {
          if (!o) {
            setCreatedKey(null);
            setCopied(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save your event key</DialogTitle>
            <DialogDescription>
              Copy this key now. You will not be able to see it again.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-primary/30 bg-background p-3 font-mono text-xs break-all select-all">
            {createdKey}
          </div>
          <DialogFooter>
            <Button
              onClick={() => {
                if (!createdKey) return;
                navigator.clipboard?.writeText(createdKey);
                setCopied(true);
                toast.success("Key copied to clipboard.");
              }}
            >
              {copied ? (
                <>
                  <Check className="size-4" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-4" />
                  Copy key
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirmation */}
      <Dialog
        open={Boolean(revokeKeyId)}
        onOpenChange={(o) => !o && setRevokeKeyId(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke key?</DialogTitle>
            <DialogDescription>
              Clients using <code>{revokeKeyId}</code> will lose access
              immediately.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevokeKeyId(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={onRevoke} disabled={busy}>
              Revoke key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
