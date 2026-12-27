import { test, expect } from "bun:test";
import worker from "../edge-gateway/worker";

test("reader cannot fall through to journal, connect or mutations, with or without tenant header", async () => {
  const tenant = crypto.randomUUID();
  const authorization = "Bearer vein_ro_" + tenant + "_" + "a".repeat(43);
  for (const path of [
    "/e/cloud",
    "/e/anything",
    "/t/" + tenant + "/e/anything",
    "/api/v1/apps/sync",
    "/v1/functions/pause",
    "/v1/functions/unpause",
    "/v1/runs/r/rewind",
    "/v1/runs/r/cancel",
    "/v1/runs/r/replay",
    "/v1/bulk/cancel-fn",
    "/v1/bulk/replay-failed",
    "/v1/bulk/delete-env",
    "/v1/realtime/publish",
    "/v1/snapshot/import",
    "/connect",
    "/future",
  ]) {
    for (const id of [tenant, undefined]) {
      const headers = { authorization, ...(id && { "x-vein-tenant-id": id }) };
      expect(
        (
          await worker.fetch(
            new Request("https://api.vein.run" + path, {
              method: "POST",
              headers,
            }),
            {} as any,
          )
        ).status,
      ).toBe(403);
    }
  }
  const headers = { authorization, "x-vein-tenant-id": crypto.randomUUID() };
  expect(
    (
      await worker.fetch(
        new Request("https://api.vein.run/health", { headers }),
        {} as any,
      )
    ).status,
  ).toBe(403);
});
