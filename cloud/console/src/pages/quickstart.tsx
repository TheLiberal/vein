import { Check, Copy, Terminal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const INSTALL_CMD = "bun add @vein-dev/sdk";

const SEND_SNIPPET = `import { Inngest } from "@vein-dev/sdk";

const app = new Inngest({
  id: "store",
  baseUrl: "https://api.vein.run",
  eventKey: process.env.VEIN_EVENT_KEY,
});

await app.send({
  id: "order-42",
  name: "order/placed",
  data: { order: 42 },
});`;

function CopyBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="relative rounded-lg border border-border bg-background/80">
      <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2">
        <span className="text-[11px] font-mono text-muted-foreground">
          {label}
        </span>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            navigator.clipboard?.writeText(code);
            setCopied(true);
            toast.success("Copied to clipboard.");
            setTimeout(() => setCopied(false), 1800);
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="overflow-x-auto p-4 text-xs leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function QuickstartPage() {
  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Quickstart</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Install the SDK, set <code className="text-foreground">VEIN_EVENT_KEY</code>{" "}
          from API keys, and reuse the same event ID on retries for durable
          idempotency.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Terminal className="size-4 text-primary" />
            1. Install the SDK
          </CardTitle>
          <CardDescription>
            Drop-in TypeScript SDK compatible with Bun, Node, and Edge runtimes.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CopyBlock code={INSTALL_CMD} label="shell" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>2. Send your first durable event</CardTitle>
          <CardDescription>
            Always provide a stable <code>id</code> per business action so
            retries deduplicate cleanly in the journal.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CopyBlock code={SEND_SNIPPET} label="index.ts" />
        </CardContent>
      </Card>
    </div>
  );
}
