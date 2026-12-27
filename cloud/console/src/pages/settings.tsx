import { Lock, SlidersHorizontal, Unlock } from "lucide-react";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCloud } from "@/lib/cloud-context";
import { BillingPage } from "@/pages/billing";
import { KeysPage } from "@/pages/keys";

export function BillingSettingsPage() {
  return <SettingsPage initialTab="billing" />;
}

export function SettingsPage({
  initialTab = "keys",
}: {
  initialTab?: "keys" | "billing" | "advanced";
}) {
  const {
    advancedMode,
    setAdvancedMode,
    payloadKey,
    forgetPayloadKey,
    setDecryptDialogOpen,
  } = useCloud();
  const [tab, setTab] = useState<"keys" | "billing" | "advanced">(initialTab);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage API keys, workspace billing, and advanced console preferences.
        </p>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "keys" | "billing" | "advanced")}
      >
        <TabsList>
          <TabsTrigger value="keys">API keys</TabsTrigger>
          <TabsTrigger value="billing">Billing</TabsTrigger>
          <TabsTrigger value="advanced">Advanced</TabsTrigger>
        </TabsList>

        <TabsContent value="keys">
          <KeysPage embedded />
        </TabsContent>

        <TabsContent value="billing">
          <BillingPage embedded />
        </TabsContent>

        <TabsContent value="advanced" className="space-y-4 max-w-2xl">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <SlidersHorizontal className="size-4 text-primary" />
                Advanced mode
              </CardTitle>
              <CardDescription>
                Always show low-level engine metadata (cell epochs, credential
                versions, raw UUIDs) and expand advanced run filters by default.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex items-center justify-between gap-4">
              <span className="text-xs text-muted-foreground">
                Status:{" "}
                <strong className="text-foreground">
                  {advancedMode ? "Enabled" : "Off (streamlined)"}
                </strong>
              </span>
              <Button
                variant={advancedMode ? "secondary" : "default"}
                size="sm"
                onClick={() => {
                  setAdvancedMode(!advancedMode);
                  toast.success(
                    !advancedMode
                      ? "Advanced mode enabled."
                      : "Switched to streamlined mode.",
                  );
                }}
              >
                {advancedMode ? "Disable advanced mode" : "Enable advanced mode"}
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {payloadKey ? (
                  <Unlock className="size-4 text-emerald-400" />
                ) : (
                  <Lock className="size-4 text-muted-foreground" />
                )}
                Client-side payload encryption
              </CardTitle>
              <CardDescription>
                Only needed if your SDK uses{" "}
                <code>encryptionMiddleware</code>. Your 32-byte AES-256 key
                stays strictly in browser memory and is never sent to Vein
                Cloud.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex items-center justify-between gap-4">
              <span className="text-xs text-muted-foreground">
                {payloadKey
                  ? "Key loaded in memory for the current app."
                  : "No decryption key loaded."}
              </span>
              {payloadKey ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    forgetPayloadKey();
                    toast.info("Decryption key cleared from memory.");
                  }}
                >
                  Forget key
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDecryptDialogOpen(true)}
                >
                  Unlock with SDK key
                </Button>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
