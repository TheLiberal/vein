import { Lock, Unlock } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { useCloud } from "@/lib/cloud-context";

export function DecryptKeyDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { unlockPayloadKey } = useCloud();
  const [rawKey, setRawKey] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await unlockPayloadKey(rawKey);
      setRawKey("");
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Invalid key");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Unlock className="size-4 text-primary" />
            Decrypt payloads in browser
          </DialogTitle>
          <DialogDescription>
            Paste your 32-byte AES-256 SDK key in hex or base64. It stays strictly
            in browser memory for the active tenant and is cleared on switch or
            reload.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="aes-key">AES-256 key</Label>
            <Input
              id="aes-key"
              type="password"
              autoComplete="off"
              placeholder="64-char hex or base64 key"
              value={rawKey}
              onChange={(e) => setRawKey(e.target.value)}
              required
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || !rawKey.trim()}>
              <Lock className="size-3.5" />
              Unlock
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
