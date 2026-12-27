import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import { handleMcpRequest } from "./mcp.js";

const numRuns = Number(process.env.VEIN_FUZZ_TRIALS ?? 1000);
if (!Number.isSafeInteger(numRuns) || numRuns < 1) throw new Error("Invalid VEIN_FUZZ_TRIALS");

test("invalid MCP arguments return Invalid params before any API call", async () => {
  const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected API request"));
  try {
    await fc.assert(fc.asyncProperty(
      fc.integer(), fc.oneof(fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.integer())),
      fc.integer({ max: -1 }), fc.string(), async (id, wrongType, limit, field) => {
        const cases = [
          ["vein_run_action", { action: "replay", failed: true, functionId: wrongType }],
          ["vein_runs", { limit }],
          ["vein_run_action", { action: "cancel" }],
          ["vein_run", {}],
          ["vein_run_action", { action: "replay", failed: true, ["unknown_" + field]: id }],
        ] as const;
        for (const [name, args] of cases) {
          const response = await handleMcpRequest({
            jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
          }, "http://localhost");
          expect(response).toEqual({ jsonrpc: "2.0", id, error: { code: -32602, message: expect.any(String) } });
          expect(request).not.toHaveBeenCalled();
        }
      }), { numRuns, seed: 305 });
  } finally {
    request.mockRestore();
  }
}, Math.max(10000, numRuns * 5));
