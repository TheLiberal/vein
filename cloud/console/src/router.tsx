import {
  lazyRouteComponent,
  useRouterState,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { SignInView } from "@/components/sign-in";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useCloud } from "@/lib/cloud-context";
import { EventsPage } from "@/pages/events";
import { FunctionsPage } from "@/pages/functions";
import { OverviewPage } from "@/pages/overview";
import { QuickstartPage } from "@/pages/quickstart";
import { RunsPage } from "@/pages/runs";
import { SettingsPage } from "@/pages/settings";

function RootLayout() {
  const { isAuthenticated, overviewLoading, overview } = useCloud();

  const path = useRouterState({ select: (state) => state.location.pathname });
  if (path === "/ops" || path === "/ops.html") return <Outlet />;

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
      <Outlet />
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
          <h1 className="text-2xl font-semibold tracking-tight">Run inspector</h1>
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
            <pre className="overflow-x-auto rounded-lg border border-border bg-background/80 p-4 text-xs">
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

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: OverviewPage,
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  component: () => <RunsPage />,
});

const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/events",
  component: EventsPage,
});

const functionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/functions",
  component: FunctionsPage,
});

const dlqRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/dlq",
  component: () => <RunsPage initialTab="dlq" />,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: () => <SettingsPage initialTab="keys" />,
});

const keysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/keys",
  component: () => <SettingsPage initialTab="keys" />,
});

const billingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/billing",
  component: () => <SettingsPage initialTab="billing" />,
});

const quickstartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/quickstart",
  component: QuickstartPage,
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
