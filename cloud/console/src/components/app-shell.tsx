import { Link, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  BookOpen,
  Layers,
  Link2,
  LogOut,
  Menu,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
  SlidersHorizontal,
  Unlock,
  UserPlus,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { DecryptKeyDialog } from "@/components/decrypt-dialog";
import { Badge } from "@/components/ui/badge";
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
import { Select } from "@/components/ui/select";
import { beginOAuth } from "@/lib/api";
import { useCloud } from "@/lib/cloud-context";
import { cn } from "@/lib/utils";

const PRIMARY_NAV = [
  { to: "/", label: "Overview", icon: Server },
  { to: "/runs", label: "Runs", icon: Activity },
  { to: "/events", label: "Events", icon: Radio },
  { to: "/functions", label: "Functions", icon: Layers },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const {
    isLocal,
    isSessionToken,
    overview,
    orgs,
    org,
    selectedTenant,
    setSelectedTenantId,
    switchWorkspace,
    refreshOverview,
    logout,
    api,
    token,
    advancedMode,
    setAdvancedMode,
    payloadKey,
    forgetPayloadKey,
    decryptDialogOpen,
    setDecryptDialogOpen,
  } = useCloud();

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [mobileOpen, setMobileOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [inviteCode, setInviteCode] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const tenants = overview?.tenants ?? [];

  async function onRefresh() {
    setRefreshing(true);
    try {
      await refreshOverview();
    } finally {
      setRefreshing(false);
    }
  }

  async function onJoinTeam(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await api<{ org: string }>("team/accept", {
        token: inviteCode.trim(),
      });
      setInviteCode("");
      setJoinOpen(false);
      switchWorkspace(res.org);
      toast.success(`Joined workspace ${res.org}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not join team");
    }
  }

  const sidebarContent = (
    <div className="flex h-full flex-col">
      {/* Brand header */}
      <div className="flex items-center justify-between border-b border-sidebar-border px-4 py-3.5">
        <Link to="/" className="flex items-center gap-2.5 group">
          <div className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-b from-primary/25 to-primary/10 border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_2px_8px_-2px_rgba(225,29,72,0.4)]">
            <img src="/favicon.svg" alt="" className="size-4.5" />
          </div>
          <div className="text-sm font-semibold tracking-tight text-foreground">
            Vein <span className="text-muted-foreground font-normal">Cloud</span>
          </div>
        </Link>
        <button
          type="button"
          className="lg:hidden rounded-md p-1 text-muted-foreground hover:text-foreground"
          onClick={() => setMobileOpen(false)}
          aria-label="Close navigation"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Workspace & App selectors */}
      {(tenants.length > 0 || (isSessionToken && orgs.length > 0)) && (
        <div className="space-y-2.5 border-b border-sidebar-border px-3 py-3">
          {isSessionToken && orgs.length > 0 && (
            <div className="space-y-1">
              <div className="px-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                Workspace
              </div>
              <Select
                ariaLabel="Workspace"
                value={org ?? orgs[0]?.org ?? ""}
                onValueChange={switchWorkspace}
                options={orgs.map((row) => ({
                  value: row.org,
                  label: `${row.org} (${row.role})`,
                }))}
                className="h-8 text-xs"
              />
            </div>
          )}
          {tenants.length > 0 && (
            <div className="space-y-1">
              <div className="px-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                App
              </div>
              <Select
                ariaLabel="App"
                value={selectedTenant?.id ?? ""}
                onValueChange={setSelectedTenantId}
                options={tenants.map((t) => ({
                  value: t.id,
                  label: `${t.name} · ${t.host.toUpperCase()}`,
                }))}
                className="h-8 text-xs"
              />
            </div>
          )}
        </div>
      )}

      {/* Primary navigation */}
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4">
        {PRIMARY_NAV.map((item) => {
          const Icon = item.icon;
          const active =
            item.to === "/"
              ? pathname === "/"
              : item.to === "/runs"
                ? pathname.startsWith("/runs") || pathname.startsWith("/dlq")
                : item.to === "/settings"
                  ? pathname.startsWith("/settings") ||
                    pathname.startsWith("/keys") ||
                    pathname.startsWith("/billing")
                  : pathname.startsWith(item.to);
          const disabled =
            tenants.length === 0 &&
            (item.to === "/runs" ||
              item.to === "/events" ||
              item.to === "/functions");
          return (
            <Link
              key={item.to}
              to={item.to}
              onClick={() => setMobileOpen(false)}
              className={cn(
                "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-all",
                active
                  ? "bg-gradient-to-b from-primary/22 to-primary/10 text-foreground border border-primary/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_2px_10px_-3px_rgba(225,29,72,0.35)]"
                  : "text-sidebar-foreground/80 border border-transparent hover:bg-sidebar-accent/80 hover:text-foreground",
                disabled && "opacity-45",
              )}
            >
              <Icon
                className={cn(
                  "size-4",
                  active ? "text-primary" : "text-muted-foreground",
                )}
              />
              {item.label}
            </Link>
          );
        })}

        {tenants.length === 0 && (
          <div className="pt-3">
            <Link
              to="/"
              onClick={() => setMobileOpen(false)}
              className="flex items-center gap-2 rounded-lg border border-dashed border-primary/35 bg-primary/5 px-2.5 py-2 text-xs font-medium text-rose-300 hover:bg-primary/10 transition-colors"
            >
              <Plus className="size-3.5" />
              Create your first app
            </Link>
          </div>
        )}
      </nav>

      {/* Subtle footer */}
      <div className="space-y-1.5 border-t border-sidebar-border p-3">
        <Link
          to="/quickstart"
          onClick={() => setMobileOpen(false)}
          className={cn(
            "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
            pathname === "/quickstart"
              ? "bg-sidebar-accent text-foreground"
              : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
          )}
        >
          <BookOpen className="size-3.5" />
          Quickstart &amp; SDK docs
        </Link>

        {isSessionToken && (
          <div className="grid grid-cols-3 gap-1 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title="Join team"
              onClick={() => setJoinOpen(true)}
            >
              <UserPlus className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title="Link OAuth provider"
              onClick={() => setLinkOpen(true)}
            >
              <Link2 className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title="Sign out"
              onClick={() => void logout()}
            >
              <LogOut className="size-3.5" />
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-transparent">
      {/* Desktop sidebar */}
      <aside className="hidden lg:block w-60 shrink-0 border-r border-sidebar-border bg-sidebar/95 sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-10 w-60 bg-sidebar border-r border-sidebar-border h-full">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-border/80 bg-background/80 backdrop-blur-md px-4 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="lg:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Menu className="size-4" />
            </Button>
            {selectedTenant && (
              <div className="hidden sm:flex items-center gap-2 text-xs text-muted-foreground truncate">
                <span className="font-medium text-foreground">
                  {selectedTenant.name}
                </span>
                {advancedMode && (
                  <>
                    <span>/</span>
                    <code className="text-[11px] text-muted-foreground">
                      {selectedTenant.id.slice(0, 8)}
                    </code>
                  </>
                )}
                <Badge
                  variant={selectedTenant.active ? "success" : "warning"}
                >
                  {selectedTenant.active ? "Active" : "Pending"}
                </Badge>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {payloadKey && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => {
                  forgetPayloadKey();
                  toast.info("Decryption key cleared from memory.");
                }}
              >
                <Unlock className="size-3 text-emerald-400" />
                Forget key
              </Button>
            )}
            {advancedMode && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                title="Advanced mode is enabled — click to disable"
                onClick={() => setAdvancedMode(false)}
              >
                <SlidersHorizontal className="size-3 text-primary" />
                Advanced
              </Button>
            )}
            {isLocal && (
              <Badge variant="outline" className="hidden sm:inline-flex font-mono">
                Local
              </Badge>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRefresh}
              disabled={refreshing}
            >
              <RefreshCw
                className={cn("size-3.5", refreshing && "animate-spin")}
              />
              Refresh
            </Button>
          </div>
        </header>

        <main className="flex-1 w-full max-w-6xl mx-auto px-4 py-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>

      <DecryptKeyDialog
        open={decryptDialogOpen}
        onOpenChange={setDecryptDialogOpen}
      />

      {/* Join team dialog */}
      <Dialog open={joinOpen} onOpenChange={setJoinOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Join team</DialogTitle>
            <DialogDescription>
              Paste an invitation code to join another Vein Cloud workspace.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onJoinTeam} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="invite-code">Invitation code</Label>
              <Input
                id="invite-code"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="Paste invitation token"
                required
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setJoinOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit">Join workspace</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Link provider dialog */}
      <Dialog open={linkOpen} onOpenChange={setLinkOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Link OAuth provider</DialogTitle>
            <DialogDescription>
              Connect GitHub or Google to your current Vein Cloud account.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                beginOAuth("github", { token, org }).catch((err: Error) =>
                  toast.error(err.message),
                )
              }
            >
              Link GitHub
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                beginOAuth("google", { token, org }).catch((err: Error) =>
                  toast.error(err.message),
                )
              }
            >
              Link Google
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
