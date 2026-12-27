import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { RotateCcw } from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { SignInView } from "@/components/sign-in";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useCloud } from "@/lib/cloud-context";

export interface RunsSearch {
  status?: string;
  fn?: string;
  env?: string;
  q?: string;
  tab?: "all" | "dlq";
}

function RootLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { isAuthenticated, overviewLoading, overview } = useCloud();
  if (pathname === "/ops" || pathname === "/ops.html") {
    return (
      <Suspense fallback={null}>
        <Outlet />
      </Suspense>
    );
  }

  if (!isAuthenticated) {
    return <SignInView />;
  }

  if (overviewLoading && !overview) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-muted-foreground">
        Connecting to Vein Cloud…
      </div>
    );
  }

  return (
    <AppShell>
      <Suspense
        fallback={
          <div className="py-12 text-center text-xs text-muted-foreground">
            Loading view…
          </div>
        }
      >
        <Outlet />
      </Suspense>
    </AppShell>
  );
}

function AlertRunDeepLink() {
  const { tenantId, runId } = alertRunRoute.useParams();
  const { api } = useCloud();
  const [data, setData] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [replaying, setReplaying] = useState(false);

  useEffect(() => {
    setLoading(true);
    api("inspect", { id: tenantId, run: runId })
      .then(setData)
      .catch((err: Error) => toast.error(err.message))
      .finally(() => setLoading(false));
  }, [api, tenantId, runId]);

  async function onReplay() {
    setReplaying(true);
    try {
      const next = await api("replay", { id: tenantId, run: runId });
      setData(next);
      toast.success("Run replayed.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Replay failed");
    } finally {
      setReplaying(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Run inspector
          </h1>
          <code className="text-xs text-muted-foreground">
            {tenantId} / {runId}
          </code>
        </div>
        <Button onClick={onReplay} disabled={loading || replaying}>
          <RotateCcw className="size-4" />
          Replay run
        </Button>
      </div>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>Inspection snapshot</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <p className="text-xs text-muted-foreground">Loading run…</p>
          ) : (
            <pre className="surface-well overflow-x-auto rounded-lg p-4 text-xs">
              {JSON.stringify(data, null, 2)}
            </pre>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: RootLayout,
});

// All console routes code-split via lazyRouteComponent
const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: lazyRouteComponent(() => import("@/pages/overview"), "OverviewPage"),
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  validateSearch: (search: Record<string, unknown>): RunsSearch => ({
    status: typeof search.status === "string" ? search.status : undefined,
    fn: typeof search.fn === "string" ? search.fn : undefined,
    env: typeof search.env === "string" ? search.env : undefined,
    q: typeof search.q === "string" ? search.q : undefined,
    tab: search.tab === "dlq" ? "dlq" : undefined,
  }),
  component: lazyRouteComponent(() => import("@/pages/runs"), "RunsRoutePage"),
});

const runDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: lazyRouteComponent(
    () => import("@/pages/runs"),
    "RunDetailRoutePage",
  ),
});

const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/events",
  component: lazyRouteComponent(() => import("@/pages/events"), "EventsPage"),
});

const functionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/functions",
  component: lazyRouteComponent(
    () => import("@/pages/functions"),
    "FunctionsPage",
  ),
});

const dlqRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/dlq",
  component: lazyRouteComponent(() => import("@/pages/runs"), "DlqRoutePage"),
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: lazyRouteComponent(() => import("@/pages/settings"), "SettingsPage"),
});

const keysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/keys",
  component: lazyRouteComponent(() => import("@/pages/settings"), "SettingsPage"),
});

const billingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/billing",
  component: lazyRouteComponent(
    () => import("@/pages/settings"),
    "BillingSettingsPage",
  ),
});

const quickstartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/quickstart",
  component: lazyRouteComponent(
    () => import("@/pages/quickstart"),
    "QuickstartPage",
  ),
});

const alertRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/tenants/$tenantId/$env/runs/$runId",
  component: AlertRunDeepLink,
});

const operations = lazyRouteComponent(() => import("@/pages/ops"));

const routeTree = rootRoute.addChildren([
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/ops",
    component: operations,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/ops.html",
    component: operations,
  }),
  overviewRoute,
  runsRoute,
  runDetailRoute,
  eventsRoute,
  functionsRoute,
  dlqRoute,
  settingsRoute,
  keysRoute,
  billingRoute,
  quickstartRoute,
  alertRunRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
