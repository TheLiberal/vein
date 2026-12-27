import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import {
  cloudApi,
  handleAuthCallback,
  isLocalMode,
  type OrgMembership,
  type OverviewResponse,
  type Tenant,
} from "./api";
import { customerAuthClient } from "./customer-auth-client";
import { importSecret } from "./payload";

interface CloudContextValue {
  token: string;
  org: string | undefined;
  isLocal: boolean;
  isAuthenticated: boolean;
  isSessionToken: boolean;
  overview: OverviewResponse | undefined;
  overviewLoading: boolean;
  overviewError: Error | null;
  orgs: OrgMembership[];
  selectedTenantId: string | undefined;
  selectedTenant: Tenant | undefined;
  setSelectedTenantId: (id: string) => void;
  setCredentials: (token: string, org?: string) => void;
  switchWorkspace: (nextOrg: string) => void;
  logout: () => Promise<void>;
  api: <T = unknown>(
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<T>;
  tenantApi: <T = unknown>(
    tenantId: string,
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<T>;
  refreshOverview: () => Promise<void>;
  // User preferences
  advancedMode: boolean;
  setAdvancedMode: (enabled: boolean) => void;
  // Local browser-only AES-256-GCM payload decryption key
  payloadKey: CryptoKey | null;
  unlockPayloadKey: (rawKey: string) => Promise<void>;
  forgetPayloadKey: () => void;
  decryptDialogOpen: boolean;
  setDecryptDialogOpen: (open: boolean) => void;
  // Pending auth callback flows (magic link / invite)
  pendingMagicToken: string | null;
  clearPendingMagicToken: () => void;
  pendingInviteCode: string | null;
  clearPendingInviteCode: () => void;
}

const CloudContext = createContext<CloudContextValue | null>(null);

export function CloudProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState("");
  const [hasCookieSession, setHasCookieSession] = useState(false);
  const [org, setOrg] = useState<string | undefined>(undefined);
  const [selectedTenantId, setSelectedTenantIdState] = useState<
    string | undefined
  >(undefined);
  const [advancedMode, setAdvancedModeState] = useState<boolean>(() => {
    try {
      return localStorage.getItem("vein-advanced") === "1";
    } catch {
      return false;
    }
  });
  const setAdvancedMode = useCallback((enabled: boolean) => {
    setAdvancedModeState(enabled);
    try {
      localStorage.setItem("vein-advanced", enabled ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, []);
  const [payloadKey, setPayloadKey] = useState<CryptoKey | null>(null);
  const [decryptDialogOpen, setDecryptDialogOpen] = useState(false);
  const [pendingMagicToken, setPendingMagicToken] = useState<string | null>(
    null,
  );
  const [pendingInviteCode, setPendingInviteCode] = useState<string | null>(
    null,
  );
  const [callbackChecked, setCallbackChecked] = useState(isLocalMode);

  const forgetPayloadKey = useCallback(() => {
    setPayloadKey(null);
  }, []);

  // Wipe decryption key from memory on pagehide
  useEffect(() => {
    window.addEventListener("pagehide", forgetPayloadKey);
    return () => window.removeEventListener("pagehide", forgetPayloadKey);
  }, [forgetPayloadKey]);

  // Check Better Auth HttpOnly cookie session + legacy OAuth callbacks on initial load
  useEffect(() => {
    if (isLocalMode) return;
    (async () => {
      const baSession = await customerAuthClient
        .getSession()
        .catch(() => null);
      if (baSession?.data?.user) {
        setHasCookieSession(true);
        setCallbackChecked(true);
        return;
      }
      try {
        const res = await handleAuthCallback({ token: "", org: undefined });
        if (!res) return;
        if (res.verifyEmail) {
          toast.info(
            "Check your email to finish signing up, then choose Link provider.",
          );
        } else if (res.magicToken) {
          setPendingMagicToken(res.magicToken);
        } else if (res.inviteCode) {
          setPendingInviteCode(res.inviteCode);
        } else if (res.token) {
          setToken(res.token);
          setOrg(res.org);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Sign-in failed");
      } finally {
        setCallbackChecked(true);
      }
    })();
  }, []);

  const isAuthenticated = isLocalMode || hasCookieSession || Boolean(token);
  const isSessionToken = hasCookieSession || token.startsWith("vs.");

  const api = useCallback(
    <T = unknown,>(path: string, body: Record<string, unknown> = {}) =>
      cloudApi<T>(path, body, { token, org }),
    [token, org],
  );

  const tenantApi = useCallback(
    async <T = unknown,>(
      tenantId: string,
      path: string,
      body: Record<string, unknown> = {},
    ) => {
      const res = await api<T & { wakePending?: boolean }>(
        `tenant/${tenantId}/v1/${path}`,
        body,
      );
      if (res && typeof res === "object" && "wakePending" in res && res.wakePending) {
        toast.info("Saved. The cell may take up to a minute to dispatch.");
      }
      return res;
    },
    [api],
  );

  const overviewQuery = useQuery({
    queryKey: ["overview", org, token ? "auth" : "local"],
    queryFn: () => api<OverviewResponse>("overview"),
    enabled: callbackChecked && isAuthenticated,
    retry: false,
  });

  // If overview fails with 401/403 in non-local mode, reset token
  useEffect(() => {
    if (overviewQuery.error && !isLocalMode && token) {
      toast.error(overviewQuery.error.message);
      setToken("");
      setOrg(undefined);
      forgetPayloadKey();
    }
  }, [overviewQuery.error, token, forgetPayloadKey]);

  const orgsQuery = useQuery({
    queryKey: ["auth-orgs", token],
    queryFn: () => api<OrgMembership[]>("auth/orgs"),
    enabled: callbackChecked && isSessionToken && Boolean(overviewQuery.data),
  });

  const tenants = overviewQuery.data?.tenants ?? [];
  const selectedTenant = useMemo(
    () => tenants.find((t) => t.id === selectedTenantId) ?? tenants[0],
    [tenants, selectedTenantId],
  );

  const setSelectedTenantId = useCallback(
    (id: string) => {
      forgetPayloadKey();
      setSelectedTenantIdState(id);
    },
    [forgetPayloadKey],
  );

  const setCredentials = useCallback((nextToken: string, nextOrg?: string) => {
    setToken(nextToken);
    if (nextOrg !== undefined) setOrg(nextOrg);
  }, []);

  const switchWorkspace = useCallback(
    (nextOrg: string) => {
      forgetPayloadKey();
      setSelectedTenantIdState(undefined);
      setOrg(nextOrg);
      queryClient.invalidateQueries({ queryKey: ["overview"] });
    },
    [forgetPayloadKey, queryClient],
  );

  const logout = useCallback(async () => {
    forgetPayloadKey();
    if (hasCookieSession) {
      await customerAuthClient.signOut().catch(() => {});
      setHasCookieSession(false);
    } else if (token.startsWith("vs.")) {
      try {
        await api("auth/logout");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to sign out");
      }
    }
    setToken("");
    setOrg(undefined);
    setSelectedTenantIdState(undefined);
    queryClient.clear();
  }, [api, forgetPayloadKey, hasCookieSession, token, queryClient]);

  const refreshOverview = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["overview"] });
  }, [queryClient]);

  const unlockPayloadKey = useCallback(async (rawKey: string) => {
    const key = await importSecret(rawKey);
    setPayloadKey(key);
    toast.success("Payload decryption key unlocked in memory.");
  }, []);

  const value: CloudContextValue = {
    token,
    org,
    isLocal: isLocalMode,
    isAuthenticated,
    isSessionToken,
    overview: overviewQuery.data,
    overviewLoading: !callbackChecked || overviewQuery.isLoading,
    overviewError: overviewQuery.error,
    orgs: orgsQuery.data ?? [],
    selectedTenantId: selectedTenant?.id,
    selectedTenant,
    setSelectedTenantId,
    setCredentials,
    switchWorkspace,
    logout,
    api,
    tenantApi,
    refreshOverview,
    advancedMode,
    setAdvancedMode,
    payloadKey,
    unlockPayloadKey,
    forgetPayloadKey,
    decryptDialogOpen,
    setDecryptDialogOpen,
    pendingMagicToken,
    clearPendingMagicToken: () => setPendingMagicToken(null),
    pendingInviteCode,
    clearPendingInviteCode: () => setPendingInviteCode(null),
  };

  return (
    <CloudContext.Provider value={value}>{children}</CloudContext.Provider>
  );
}

export function useCloud() {
  const ctx = useContext(CloudContext);
  if (!ctx) throw new Error("useCloud must be used inside CloudProvider");
  return ctx;
}
