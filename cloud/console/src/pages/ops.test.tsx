import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { Fleet } from "./ops";
import type { Overview, Pool } from "../../../control-plane/ops-types";

const overview: Overview = {
  tenants: 1,
  active: 1,
  archived: 0,
  pools: { total: 1, healthy: 1, degraded: 0 },
  leases: { active: 1, soonest: Date.now() + 10000 },
  usage: { runs: "5", steps: "20", egress: "1024" },
  traffic: { requests: 100, errors: 1 },
  voters: [1, 2, 3].map((id) => ({ id, reachable: true, votes: 1, live: 1, epochs: 1 })),
  cells: [
    {
      tenant: "tenant",
      host: "iad",
      epoch: 2,
      archived: false,
      votes: 3,
      expires: Date.now() + 10000,
      backupAt: null,
    },
  ],
  audit: [],
  failovers: [],
};
const pool: Pool = {
  host: "iad",
  status: "healthy",
  hostname: "pool-1",
  region: "iad",
  uptime: 120,
  cores: 4,
  load: [1, 1, 1],
  free: 5,
  total: 10,
  rss: 1,
  heap: 1,
  diskFree: 2,
  diskTotal: 10,
  fds: null,
  active: 1,
  requests: 100,
  errors: 1,
  cells: [
    {
      tenantId: "tenant",
      epoch: 2,
      pid: 42,
      state: "serving",
      heartbeat: Date.now(),
      dbBytes: 1024,
      walBytes: 0,
      replicating: true,
      lastSnapshot: Date.now(),
      lastReplica: Date.now(),
      lagSeconds: 10,
    },
  ],
};
test("matches the active placement and shows voter, backup and HTTP health", () => {
  const html = renderToStaticMarkup(<Fleet overview={overview} hosts={[pool]} />);
  for (const label of ["Healthy", "3 / 3", "serving / 42", "1.00%", "pool-1"])
    expect(html).toContain(label);
});
test("a previous epoch cannot supply the live PID or backup", () => {
  const html = renderToStaticMarkup(
    <Fleet overview={overview} hosts={[{ ...pool, cells: [{ ...pool.cells[0], epoch: 1 }] }]} />,
  );
  expect(html).toContain("Degraded");
  expect(html).toContain("0 / 1");
  expect(html).not.toContain("serving / 42");
});
test("missing snapshot or stale replication degrades the fleet", () => {
  for (const patch of [{ lastSnapshot: null }, { lagSeconds: 121 }, { replicating: false }]) {
    const html = renderToStaticMarkup(
      <Fleet overview={overview} hosts={[{ ...pool, cells: [{ ...pool.cells[0], ...patch }] }]} />,
    );
    expect(html).toContain("Degraded");
  }
});
