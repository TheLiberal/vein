import {
  ChevronDown,
  ChevronRight,
  Fingerprint,
  KeyRound,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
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
import { Input, Label } from "@/components/ui/input";
import { useCloud } from "@/lib/cloud-context";
import { customerAuthClient } from "@/lib/customer-auth-client";

export function SignInView() {
  const {
    api,
    setCredentials,
    pendingMagicToken,
    clearPendingMagicToken,
    pendingInviteCode,
    clearPendingInviteCode,
  } = useCloud();
  const [email, setEmail] = useState("");
  const [orgToken, setOrgToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [magicEmail, setMagicEmail] = useState("");
  const [busy, setBusy] = useState(false);

  async function onMagicSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await customerAuthClient.signIn.magicLink({
        email: email.trim(),
        callbackURL: window.location.origin + "/",
      });
      if (res.error) {
        toast.error(res.error.message ?? "Failed to send sign-in link.");
        return;
      }
      toast.success(
        "Check your email for a sign-in link valid for 10 minutes.",
      );
      setEmail("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send link");
    } finally {
      setBusy(false);
    }
  }

  async function onPasskeySignIn() {
    setBusy(true);
    try {
      const res = await customerAuthClient.signIn.passkey();
      if (res?.error) {
        toast.error(res.error.message ?? "Passkey sign-in failed.");
        return;
      }
      window.location.reload();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Passkey assertion cancelled.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function onOAuth(provider: "github" | "google") {
    setBusy(true);
    try {
      const res = await customerAuthClient.signIn.social({
        provider,
        callbackURL: window.location.origin + "/",
      });
      if (res?.error) {
        toast.error(res.error.message ?? "OAuth failed.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OAuth failed");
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

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center gap-3">
          <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_6px_20px_-4px_rgba(225,29,72,0.45)]">
            <img src="/favicon.svg" alt="Vein" className="size-7" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Vein{" "}
              <span className="text-muted-foreground font-normal">Cloud</span>
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Sign in with a passkey, magic link, or connected provider.
            </p>
          </div>
        </div>

        <Card>
          <CardContent className="pt-6 space-y-5">
            <Button
              type="button"
              className="w-full"
              onClick={onPasskeySignIn}
              disabled={busy}
            >
              <Fingerprint className="size-4" />
              Sign in with Passkey
            </Button>

            <form onSubmit={onMagicSubmit} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="magic-email">Email</Label>
                <Input
                  id="magic-email"
                  type="email"
                  autoComplete="email webauthn"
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
                disabled={busy}
                onClick={() => void onOAuth("github")}
              >
                GitHub
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void onOAuth("google")}
              >
                Google
              </Button>
            </div>

            <div className="border-t border-border pt-3">
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              >
                {showToken ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                <KeyRound className="size-3" />
                Use an organization or scoped API token
              </button>

              {showToken && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (orgToken.trim()) setCredentials(orgToken.trim());
                  }}
                  className="mt-3 space-y-2.5"
                >
                  <Input
                    type="password"
                    placeholder="Paste organization token"
                    value={orgToken}
                    onChange={(e) => setOrgToken(e.target.value)}
                    required
                  />
                  <Button type="submit" variant="outline" className="w-full">
                    Connect with token
                  </Button>
                </form>
              )}
            </div>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-muted-foreground flex items-center justify-center gap-1.5">
          <ShieldCheck className="size-3.5 text-primary" />
          Protected by HttpOnly session cookies &amp; WebAuthn.
        </p>
      </div>

      {/* Legacy magic link completion dialog */}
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
              Copy your invitation code. After signing in, open Join team from
              the sidebar to accept it.
            </DialogDescription>
          </DialogHeader>
          <div className="surface-well rounded-lg p-3 font-mono text-xs break-all select-all">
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
