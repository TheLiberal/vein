import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isId } from "./service";

export const telemetryPath = "/internal/ops/telemetry";
export function equal(a: string, b: string) {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}
export function signature(digest: string, time: string) {
  return createHmac("sha256", digest)
    .update("GET " + telemetryPath + "\n" + time)
    .digest("hex");
}

// Never store arbitrary text, even temporarily in the ring. Engine diagnostics
// can include URLs, credentials, exception details or multi-line event bodies.
const messages = [
  "Control started",
  "Request failed",
  "Quorum unavailable",
  "Voter unreachable",
  "Voter recovered",
  "Agent started",
  "Engine launched",
  "Engine stopped",
  "Assignments unavailable",
  "Upgrade rolled back",
  "Unavailable release",
  "Grant refresh failed",
  "Usage sample failed",
  "Fenced",
  "Lease acquired",
  "Listening",
  "Shutdown",
  "Sync failed",
  "Bind failed",
  "Database unavailable",
  "Engine warning",
  "Engine error",
  "Output redacted",
  "Stream closed",
] as const;
export type Message = (typeof messages)[number];
export type Entry = {
  timestamp: number;
  level: "info" | "warn" | "error";
  component: "host-agent" | "engine" | "control-plane" | "quorum";
  tenantId?: string;
  message: Message;
};
export function clean(e: Entry): Entry {
  if (
    !Number.isSafeInteger(e.timestamp) ||
    !["info", "warn", "error"].includes(e.level) ||
    !["host-agent", "engine", "control-plane", "quorum"].includes(e.component)
  )
    throw Error();
  return {
    timestamp: e.timestamp,
    level: e.level,
    component: e.component,
    tenantId:
      typeof e.tenantId === "string" && isId(e.tenantId)
        ? e.tenantId
        : undefined,
    message: messages.includes(e.message) ? e.message : "Output redacted",
  };
}
export class Ring {
  private entries: Entry[] = [];
  private size = 0;
  constructor(
    private count = 500,
    private bytes = 96000,
  ) {}
  add(
    component: Entry["component"],
    level: Entry["level"],
    message: Message,
    tenantId?: string,
  ) {
    const entry = clean({
      timestamp: Date.now(),
      component,
      level,
      message,
      tenantId,
    });
    this.entries.push(entry);
    this.size += Buffer.byteLength(JSON.stringify(entry));
    while (this.entries.length > this.count || this.size > this.bytes)
      this.size -= Buffer.byteLength(JSON.stringify(this.entries.shift()!));
  }
  read() {
    return this.entries.slice();
  }
}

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
  logs: Entry[];
};
export class Counters {
  requests = 0;
  errors = 0;
  record(status: number) {
    this.requests++;
    if (status >= 500) this.errors++;
  }
}
