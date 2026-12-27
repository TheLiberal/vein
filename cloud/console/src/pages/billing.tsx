import { CreditCard, Plus } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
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
import { Label } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { LedgerEntry } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import { formatDateTime, formatMoney } from "@/lib/utils";

const KIND_LABELS: Record<string, string> = {
  reserve: "Cell reservation",
  release: "Reservation released",
  adjust: "Payment adjustment",
};

export function BillingPage({ embedded = false }: { embedded?: boolean }) {
  const { overview, isLocal, api, refreshOverview } = useCloud();
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [amount, setAmount] = useState("2900");
  const [submitting, setSubmitting] = useState(false);

  const balance = overview?.balance ?? 0;
  const ledger = overview?.ledger ?? [];
  const tier = overview?.tier ?? "prepaid";

  const chartData = useMemo(() => {
    return [...ledger]
      .reverse()
      .slice(-16)
      .map((entry, idx) => ({
        id: idx,
        label: new Date(entry.created_at).toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        }),
        dollars: Number((entry.cents / 100).toFixed(2)),
        kind: KIND_LABELS[entry.kind] ?? "Top-up",
      }));
  }, [ledger]);

  const columns: DataColumnDef<LedgerEntry>[] = useMemo(
    () => [
      {
        accessorKey: "kind",
        header: "Activity",
        cell: ({ row }) => {
          const k = row.original.kind;
          return (
            <div className="flex items-center gap-2">
              <Badge
                variant={
                  row.original.cents >= 0 ? "success" : "secondary"
                }
              >
                {KIND_LABELS[k] ?? "Top-up"}
              </Badge>
            </div>
          );
        },
      },
      {
        accessorKey: "created_at",
        header: "Timestamp",
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDateTime(row.original.created_at)}
          </span>
        ),
      },
      {
        accessorKey: "cents",
        header: "Amount",
        cell: ({ row }) => (
          <code
            className={`text-xs font-medium tabular-nums ${
              row.original.cents >= 0 ? "text-emerald-400" : "text-foreground"
            }`}
          >
            {row.original.cents >= 0 ? "+" : ""}
            {formatMoney(row.original.cents)}
          </code>
        ),
      },
    ],
    [],
  );

  async function onTopUp(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await api<{ url?: string }>("checkout", {
        cents: Number(amount),
        operation: crypto.randomUUID(),
      });
      setTopUpOpen(false);
      await refreshOverview();
      if (res?.url) {
        window.location.assign(res.url);
      } else {
        toast.success("Credits added to workspace balance.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Checkout failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        {!embedded ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Billing</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {isLocal
                ? "Simulated payments only. No card is charged in local mode."
                : "Checkout uses the Vein Stripe sandbox."}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {isLocal
              ? "Simulated payments only. No card is charged in local mode."
              : "Checkout uses the Vein Stripe sandbox."}
          </p>
        )}
        <Button onClick={() => setTopUpOpen(true)}>
          <Plus className="size-4" />
          Top up credits
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardDescription className="flex items-center justify-between">
              <span>Prepaid balance</span>
              <CreditCard className="size-4 text-primary" />
            </CardDescription>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">
              {formatMoney(balance)}
            </div>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Current tier:{" "}
            <span className="font-medium text-foreground capitalize">
              {tier}
            </span>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="pb-2">
            <CardTitle>Ledger cashflow</CardTitle>
            <CardDescription>
              Recent top-ups (green) and cell reservations (crimson).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {chartData.length > 0 ? (
              <div className="h-44 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartData}
                    margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid
                      stroke="#1f1f29"
                      strokeDasharray="3 3"
                      vertical={false}
                    />
                    <XAxis
                      dataKey="label"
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
                      formatter={(val) => [`$${Number(val).toFixed(2)}`, "Amount"]}
                    />
                    <Bar dataKey="dollars" radius={[4, 4, 0, 0]}>
                      {chartData.map((entry) => (
                        <Cell
                          key={entry.id}
                          fill={entry.dollars >= 0 ? "#10b981" : "#e11d48"}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <p className="py-8 text-center text-xs text-muted-foreground">
                No ledger activity yet.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="space-y-3">
        <h2 className="text-base font-semibold tracking-tight">
          Recent activity
        </h2>
        <DataTable
          data={ledger}
          columns={columns}
          emptyState={
            <Card className="border-dashed">
              <CardContent className="py-10 text-center text-xs text-muted-foreground">
                No transactions recorded yet.
              </CardContent>
            </Card>
          }
        />
      </div>

      <Dialog open={topUpOpen} onOpenChange={setTopUpOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Top up credits</DialogTitle>
            <DialogDescription>
              Add prepaid credits for isolated cell reservations.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onTopUp} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Amount</Label>
              <Select
                ariaLabel="Amount"
                value={amount}
                onValueChange={setAmount}
                options={[
                  { value: "2900", label: "$29.00 (1 cell)" },
                  { value: "5800", label: "$58.00 (2 cells)" },
                  { value: "14500", label: "$145.00 (5 cells)" },
                ]}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setTopUpOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={submitting}>
                {isLocal ? "Simulate payment" : "Open Checkout"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
