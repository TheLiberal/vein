import { useQuery } from "@tanstack/react-query";
import {
  Ban,
  Check,
  CheckCircle2,
  Copy,
  Fingerprint,
  Mail,
  Trash2,
  UserPlus,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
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
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { CONTROL_BASE } from "@/lib/api";

export type OpsRole = "member" | "admin" | "superadmin";

export interface OpsUserRow {
  id: string;
  email: string;
  name: string;
  role: OpsRole;
  disabled: boolean;
  twoFactorEnabled: boolean;
  passkeyCount: number;
  createdAt: string;
}

interface OpsInviteRow {
  token: string;
  email: string;
  role: OpsRole;
  expiresAt: string;
  createdAt: string;
}

interface UsersResponse {
  users: OpsUserRow[];
  invites: OpsInviteRow[];
}

async function opsPost<T = unknown>(
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${CONTROL_BASE}/ops/${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data as T;
}

const ROLE_OPTIONS: Array<{ value: OpsRole; label: string }> = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
  { value: "superadmin", label: "Superadmin" },
];

export function OpsUsersPanel({
  currentUserId,
  currentRole,
}: {
  currentUserId: string;
  currentRole: OpsRole;
}) {
  const isSuperadmin = currentRole === "superadmin";
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<OpsRole>("member");
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const usersQuery = useQuery<UsersResponse>({
    queryKey: ["ops-users"],
    queryFn: async () => {
      const res = await fetch(`${CONTROL_BASE}/ops/users`, {
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Failed to load operators");
      return res.json();
    },
    retry: false,
  });

  async function onInvite(e: FormEvent) {
    e.preventDefault();
    setBusyId("invite");
    try {
      const res = await opsPost<{ inviteUrl: string }>("users/invite", {
        email: inviteEmail.trim(),
        role: inviteRole,
      });
      setInviteEmail("");
      setInviteOpen(false);
      setCreatedInviteUrl(res.inviteUrl);
      toast.success("Invitation created.");
      await usersQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not invite user");
    } finally {
      setBusyId(null);
    }
  }

  async function onChangeRole(user: OpsUserRow, role: OpsRole) {
    setBusyId(user.id);
    try {
      await opsPost("users/update", { id: user.id, role });
      toast.success(`Updated ${user.email} to ${role}.`);
      await usersQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update role");
    } finally {
      setBusyId(null);
    }
  }

  async function onToggleDisabled(user: OpsUserRow) {
    setBusyId(user.id);
    try {
      await opsPost("users/update", { id: user.id, disabled: !user.disabled });
      toast.success(
        user.disabled ? `Re-enabled ${user.email}.` : `Disabled ${user.email}.`,
      );
      await usersQuery.refetch();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update status",
      );
    } finally {
      setBusyId(null);
    }
  }

  async function onRemove(user: OpsUserRow) {
    setBusyId(user.id);
    try {
      await opsPost("users/remove", { id: user.id });
      toast.success(`Removed ${user.email}.`);
      await usersQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove user");
    } finally {
      setBusyId(null);
    }
  }

  async function onRevokeInvite(token: string) {
    setBusyId(token);
    try {
      await opsPost("users/invite/revoke", { token });
      toast.success("Invitation revoked.");
      await usersQuery.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not revoke");
    } finally {
      setBusyId(null);
    }
  }

  const users = usersQuery.data?.users ?? [];
  const invites = usersQuery.data?.invites ?? [];
  const allowedInviteRoles = isSuperadmin
    ? ROLE_OPTIONS
    : ROLE_OPTIONS.filter((r) => r.value === "member");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">
            Admin users
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Manage operator roles (member, admin, superadmin), MFA enrollment,
            and workspace invitations.
          </p>
        </div>
        <Button size="sm" onClick={() => setInviteOpen(true)}>
          <UserPlus className="size-3.5" />
          Invite user
        </Button>
      </div>

      {/* Users table */}
      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>User</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>MFA</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Settings</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((u) => {
              const isSelf = u.id === currentUserId;
              const canEditStatus =
                !isSelf && (isSuperadmin || u.role === "member");
              return (
                <TableRow key={u.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <div>
                        <div className="font-medium text-foreground flex items-center gap-2">
                          {u.name}
                          {isSelf && (
                            <Badge variant="outline" className="text-[10px]">
                              You
                            </Badge>
                          )}
                        </div>
                        <div className="text-xs font-mono text-muted-foreground">
                          {u.email}
                        </div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    {isSuperadmin && !isSelf ? (
                      <Select
                        ariaLabel={`Role for ${u.email}`}
                        className="w-36 h-8 text-xs"
                        value={u.role}
                        disabled={busyId === u.id}
                        onValueChange={(val) =>
                          void onChangeRole(u, val as OpsRole)
                        }
                        options={ROLE_OPTIONS}
                      />
                    ) : (
                      <Badge
                        variant={
                          u.role === "superadmin"
                            ? "default"
                            : u.role === "admin"
                              ? "info"
                              : "secondary"
                        }
                        className="capitalize"
                      >
                        {u.role}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {u.passkeyCount > 0 && (
                        <Badge variant="success" className="text-[10px]">
                          <Fingerprint className="size-3" />
                          Passkey ({u.passkeyCount})
                        </Badge>
                      )}
                      {u.twoFactorEnabled && (
                        <Badge variant="success" className="text-[10px]">
                          TOTP
                        </Badge>
                      )}
                      {u.passkeyCount === 0 && !u.twoFactorEnabled && (
                        <Badge variant="warning" className="text-[10px]">
                          Pending MFA
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={u.disabled ? "destructive" : "success"}>
                      {u.disabled ? "Disabled" : "Active"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1.5">
                      {canEditStatus && (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={busyId === u.id}
                          onClick={() => void onToggleDisabled(u)}
                        >
                          {u.disabled ? (
                            <>
                              <CheckCircle2 className="size-3" />
                              Enable
                            </>
                          ) : (
                            <>
                              <Ban className="size-3" />
                              Disable
                            </>
                          )}
                        </Button>
                      )}
                      {isSuperadmin && !isSelf && (
                        <Button
                          variant="destructive"
                          size="xs"
                          disabled={busyId === u.id}
                          onClick={() => void onRemove(u)}
                        >
                          <Trash2 className="size-3" />
                          Remove
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {/* Pending invitations */}
      {invites.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Mail className="size-4 text-primary" />
              Pending invitations
            </CardTitle>
            <CardDescription>
              Invitations expire automatically after 7 days.
            </CardDescription>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Email</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invites.map((inv) => (
                <TableRow key={inv.token}>
                  <TableCell className="font-mono text-xs">
                    {inv.email}
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary" className="capitalize">
                      {inv.role}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                    {new Date(inv.expiresAt).toLocaleDateString()}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={busyId === inv.token}
                      onClick={() => void onRevokeInvite(inv.token)}
                    >
                      Revoke
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* Invite user modal */}
      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Invite operator</DialogTitle>
            <DialogDescription>
              Invited users set a password and must enroll a Passkey or TOTP
              authenticator before viewing fleet telemetry.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={onInvite} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ops-inv-email">Email</Label>
              <Input
                id="ops-inv-email"
                type="email"
                placeholder="teammate@vein.run"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Role</Label>
              <Select
                ariaLabel="Role"
                value={inviteRole}
                onValueChange={(v) => setInviteRole(v as OpsRole)}
                options={allowedInviteRoles}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setInviteOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={busyId === "invite" || !inviteEmail.trim()}
              >
                Send invite
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Invite link reveal modal */}
      <Dialog
        open={Boolean(createdInviteUrl)}
        onOpenChange={(o) => {
          if (!o) {
            setCreatedInviteUrl(null);
            setCopied(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Invitation link ready</DialogTitle>
            <DialogDescription>
              An email has been dispatched (if Resend is configured). You can
              also share this one-time link directly.
            </DialogDescription>
          </DialogHeader>
          <div className="surface-well rounded-lg p-3 font-mono text-xs break-all select-all">
            {createdInviteUrl}
          </div>
          <DialogFooter>
            <Button
              onClick={() => {
                if (!createdInviteUrl) return;
                navigator.clipboard?.writeText(createdInviteUrl);
                setCopied(true);
                toast.success("Invite link copied.");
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
                  Copy invite link
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
