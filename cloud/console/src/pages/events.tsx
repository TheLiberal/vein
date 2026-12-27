import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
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
import { Input, Label, Textarea } from "@/components/ui/input";
import type { EventItem } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import {
  eventContext,
  isEncryptedPayload,
  openPayload,
  sealPayload,
} from "@/lib/payload";
import { formatDateTime } from "@/lib/utils";

export function EventsPage() {
  const { selectedTenant, tenantApi, payloadKey, setDecryptDialogOpen } =
    useCloud();
  const [nameFilter, setNameFilter] = useState("");
  const [envFilter, setEnvFilter] = useState("");
  const [applied, setApplied] = useState({ name: "", env: "" });
  const [live, setLive] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [eventName, setEventName] = useState("");
  const [eventEnv, setEventEnv] = useState("prod");
  const [eventJson, setEventJson] = useState("{}");
  const [sending, setSending] = useState(false);
  const [decoded, setDecoded] = useState<
    Record<string, { value?: unknown; error?: string }>
  >({});

  const eventsQuery = useQuery({
    queryKey: ["tenant-events", selectedTenant?.id, applied],
    queryFn: () =>
      tenantApi<{ data: EventItem[]; nextCursor?: string }>(
        selectedTenant!.id,
        "events",
        applied,
      ),
    enabled: Boolean(selectedTenant),
    refetchInterval: live && !sendOpen ? 5000 : false,
    retry: false,
  });

  const events = (eventsQuery.data?.data ?? []).filter(
    (e) => !(e.name === "vein/console.wake" && e.env === `console-${e.id}`),
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const next: Record<string, { value?: unknown; error?: string }> = {};
      for (const e of events) {
        if (!isEncryptedPayload(e.data)) {
          next[e.id] = { value: e.data };
          continue;
        }
        if (!payloadKey) {
          next[e.id] = {
            error: "Encrypted payload",
          };
          continue;
        }
        try {
          next[e.id] = {
            value: await openPayload(payloadKey, e.data, eventContext(e)),
          };
        } catch {
          next[e.id] = {
            error: "Cannot authenticate payload. Check the key and identity.",
          };
        }
      }
      if (!cancelled) setDecoded(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [eventsQuery.data, payloadKey]);

  async function onSendEvent(e: FormEvent) {
    e.preventDefault();
    if (!selectedTenant) return;
    setSending(true);
    try {
      const event = {
        id: crypto.randomUUID(),
        name: eventName.trim(),
        env: eventEnv.trim(),
        data: JSON.parse(eventJson),
      };
      if (payloadKey) {
        event.data = await sealPayload(
          payloadKey,
          event.data,
          eventContext(event),
        );
      }
      await tenantApi(selectedTenant.id, "events/send", event);
      setSendOpen(false);
      setEventName("");
      setEventJson("{}");
      toast.success("Event sent.");
      await eventsQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send event");
    } finally {
      setSending(false);
    }
  }

  async function onReplayEvent(e: EventItem) {
    if (!selectedTenant) return;
    try {
      const nextEvent = {
        id: crypto.randomUUID(),
        env: e.env,
        name: e.name,
        data: e.data,
      };
      if (isEncryptedPayload(e.data)) {
        if (!payloadKey) {
          toast.error("Unlock your SDK key before replaying encrypted events.");
          return;
        }
        const plain = await openPayload(payloadKey, e.data, eventContext(e));
        nextEvent.data = await sealPayload(
          payloadKey,
          plain,
          eventContext(nextEvent),
        );
      }
      await tenantApi(selectedTenant.id, "events/send", nextEvent);
      toast.success(`Replayed ${e.name}.`);
      await eventsQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Replay failed");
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
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Events</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Durable event stream for{" "}
            <span className="font-medium text-foreground">
              {selectedTenant.name}
            </span>
            .
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant={live ? "secondary" : "outline"}
            size="sm"
            onClick={() => setLive((v) => !v)}
          >
            <Radio
              className={`size-3.5 ${live ? "text-emerald-400 animate-pulse" : ""}`}
            />
            {live ? "Live (5s)" : "Start live"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void eventsQuery.refetch()}
          >
            <RefreshCw
              className={`size-3.5 ${eventsQuery.isFetching ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          <Button size="sm" onClick={() => setSendOpen(true)}>
            <Send className="size-3.5" />
            Send test event
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="pt-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setApplied({ name: nameFilter.trim(), env: envFilter.trim() });
            }}
            className="flex flex-wrap gap-3"
          >
            <Input
              className="flex-1 min-w-[200px]"
              placeholder="Event name"
              value={nameFilter}
              onChange={(e) => setNameFilter(e.target.value)}
            />
            <Input
              className="w-44"
              placeholder="Environment"
              value={envFilter}
              onChange={(e) => setEnvFilter(e.target.value)}
            />
            <Button type="submit" size="sm">
              Apply
            </Button>
          </form>
        </CardContent>
      </Card>

      {eventsQuery.error && (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardContent className="flex items-center gap-3 py-4 text-sm text-amber-200">
            <AlertTriangle className="size-4 shrink-0 text-amber-400" />
            {eventsQuery.error.message}
          </CardContent>
        </Card>
      )}

      {events.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {eventsQuery.isLoading ? "Loading events…" : "No events found."}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {events.map((e) => {
            const dec = decoded[e.id];
            return (
              <Card key={e.id}>
                <CardHeader className="pb-2 flex-row items-start justify-between gap-4 space-y-0">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <CardTitle className="font-mono">{e.name}</CardTitle>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {e.env}
                      </Badge>
                    </div>
                    <CardDescription className="mt-1 font-mono text-[11px]">
                      {formatDateTime(e.receivedAtMs || e.ts)} · {e.id}
                    </CardDescription>
                  </div>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => void onReplayEvent(e)}
                  >
                    <RotateCcw className="size-3.5" />
                    Replay
                  </Button>
                </CardHeader>
                <CardContent>
                  {dec?.error ? (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
                      <span>{dec.error}</span>
                      {!payloadKey && (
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
                      {JSON.stringify(dec?.value ?? e.data ?? {}, null, 2)}
                    </pre>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={sendOpen} onOpenChange={setSendOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send test event</DialogTitle>
            <DialogDescription>
              {payloadKey
                ? "Payload will be encrypted locally using your unlocked AES-256 key."
                : "Sends unencrypted JSON data directly to the live cell."}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onSendEvent} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ev-name">Event name</Label>
              <Input
                id="ev-name"
                placeholder="order/placed"
                value={eventName}
                onChange={(e) => setEventName(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-env">Environment</Label>
              <Input
                id="ev-env"
                value={eventEnv}
                onChange={(e) => setEventEnv(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-json">JSON data</Label>
              <Textarea
                id="ev-json"
                rows={5}
                value={eventJson}
                onChange={(e) => setEventJson(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setSendOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={sending || !eventName.trim()}>
                Send event
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
