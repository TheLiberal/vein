import { KeyRound, Mail, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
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
import { Input, Label } from "@/components/ui/input";
import { beginOAuth } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";

export function SignInView() {
  const {
    api,
    setCredentials,
    pendingMagicToken,
    clearPendingMagicToken,
    pendingInviteCode,
    clearPendingInviteCode,
  } = useCloud();
  const [orgToken, setOrgToken] = useState("");
  const [email, setEmail] = useState("");
  const [magicEmail, setMagicEmail] = useState("");
  const [busy, setBusy] = useState(false);

  async function onMagicSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api("auth/magic", { email });
      toast.success("Check your email for a sign-in link valid for 10 minutes.");
      setEmail("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send link");
    } finally {
      setBusy(false);
    }
  }

  async function onVerifyMagic(e: FormEvent) {
    e.preventDefault();
    if (!pendingMagicToken) return;
    setBusy(true);
    try {
      const res = await api<{ token: string; org?: string }>(
        "auth/magic/verify",
        { token: pendingMagicToken, email: magicEmail },
      );
      clearPendingMagicToken();
      setCredentials(res.token, res.org);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setBusy(false);
    }
  }

  async function onOAuth(provider: "github" | "google") {
    try {
      await beginOAuth(provider, { token: "" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OAuth failed");
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center gap-3">
          <div className="flex size-12 items-center justify-center rounded-2xl border border-primary/25 bg-primary/10 shadow-lg shadow-primary/10">
            <img src="/favicon.svg" alt="Vein" className="size-7" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Vein <span className="text-muted-foreground font-normal">Cloud</span>
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Sign in with an organization token, email link, or OAuth provider.
            </p>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="size-4 text-primary" />
              Organization Token
            </CardTitle>
            <CardDescription>
              Connect directly using a workspace or scoped API token.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (orgToken.trim()) setCredentials(orgToken.trim());
              }}
              className="space-y-3"
            >
              <div className="space-y-1.5">
                <Label htmlFor="org-token">Token</Label>
                <Input
                  id="org-token"
                  type="password"
                  placeholder="Paste organization token"
                  value={orgToken}
                  onChange={(e) => setOrgToken(e.target.value)}
                  required
                />
              </div>
              <Button type="submit" className="w-full">
                Connect
              </Button>
            </form>

            <div className="relative flex items-center py-1">
              <div className="flex-1 border-t border-border" />
              <span className="px-3 text-[11px] uppercase tracking-wider text-muted-foreground">
                or
              </span>
              <div className="flex-1 border-t border-border" />
            </div>

            <form onSubmit={onMagicSubmit} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="magic-email">Email link</Label>
                <Input
                  id="magic-email"
                  type="email"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <Button
                type="submit"
                variant="outline"
                className="w-full"
                disabled={busy}
              >
                <Mail className="size-4" />
                Email a sign-in link
              </Button>
            </form>

            <div className="grid grid-cols-2 gap-2.5">
              <Button
                type="button"
                variant="secondary"
                onClick={() => onOAuth("github")}
              >
                GitHub
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => onOAuth("google")}
              >
                Google
              </Button>
            </div>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-muted-foreground flex items-center justify-center gap-1.5">
          <ShieldCheck className="size-3.5 text-primary" />
          Session credentials remain strictly in memory.
        </p>
      </div>

      {/* Magic link completion dialog */}
      <Dialog
        open={Boolean(pendingMagicToken)}
        onOpenChange={(o) => !o && clearPendingMagicToken()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm your email</DialogTitle>
            <DialogDescription>
              Enter the email address you used to request this sign-in link.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onVerifyMagic} className="space-y-4">
            <Input
              type="email"
              placeholder="you@company.com"
              value={magicEmail}
              onChange={(e) => setMagicEmail(e.target.value)}
              required
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={clearPendingMagicToken}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                Verify &amp; sign in
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Invite code dialog */}
      <Dialog
        open={Boolean(pendingInviteCode)}
        onOpenChange={(o) => !o && clearPendingInviteCode()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Team invitation</DialogTitle>
            <DialogDescription>
              Copy your invitation code. After signing in, open Join team from the
              sidebar to accept it.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-border bg-background p-3 font-mono text-xs break-all select-all">
            {pendingInviteCode}
          </div>
          <DialogFooter>
            <Button
              type="button"
              onClick={() => {
                if (pendingInviteCode) {
                  navigator.clipboard?.writeText(pendingInviteCode);
                  toast.success("Invitation code copied.");
                }
                clearPendingInviteCode();
              }}
            >
              Copy &amp; continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
