export type LogLine = {
  timestamp: number;
  level: "info" | "warn" | "error";
  component: "host-agent" | "engine" | "control-plane" | "quorum";
  tenantId?: string;
  message: string;
  host: string;
};
export type Runtime = {
  tenantId: string;
  epoch: number;
  pid: number | null;
  state: "serving" | "starting" | "sleeping" | "suspended" | "fenced";
  dbBytes: number | null;
  walBytes: number | null;
  heartbeat: number;
  replicating: boolean;
  lastSnapshot: number | null;
  lastReplica: number | null;
  lagSeconds: number | null;
};
export type Telemetry = {
  requests: number;
  errors: number;
  hostname: string;
  region: string;
  uptime: number;
  load: number[];
  cores: number;
  rss: number;
  heap: number;
  free: number;
  total: number;
  diskFree: number | null;
  diskTotal: number | null;
  fds: number | null;
  active: number;
  cells: Runtime[];
  logs: Omit<LogLine, "host">[];
};

export type Pool = { host: string } & (
  | { status: "unreachable" }
  | ({ status: "healthy" | "degraded" } & Omit<Telemetry, "logs">)
);
export type Overview = {
  tenants: number;
  active: number;
  archived: number;
  pools: { total: number; healthy: number; degraded: number };
  leases: { active: number; soonest: number | null };
  usage: { runs: string; steps: string; egress: string };
  traffic: { requests: number; errors: number };
  voters: {
    id: number;
    reachable: boolean;
    live?: number;
    votes?: number;
    epochs: number | null;
  }[];
  cells: {
    tenant: string;
    epoch: number;
    host: string;
    archived: boolean;
    votes: number;
    expires: number | null;
    backupAt: string | null;
  }[];
  audit: { action: string; at: string }[];
  failovers: { tenant: string | null; at: string }[];
};
