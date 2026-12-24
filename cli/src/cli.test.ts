import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpRequest } from "./mcp.js";

const PORT = 18299;
const URL = `http://127.0.0.1:${PORT}`;
let tempDir: string;
let proc: ReturnType<typeof Bun.spawn>;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "vein-mcp-"));
  const binPath = join(import.meta.dir, "../../bin/vein");
  proc = Bun.spawn([binPath, "--port", String(PORT), "--db", join(tempDir, "mcp.db"), "--poll-ms", "20"]);
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL}/health`)).ok) break;
    } catch {}
    await Bun.sleep(50);
  }
});

afterAll(() => {
  proc?.kill();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein MCP Server", () => {
  test("initialize, tools/list, resources/list, and live tool calls", async () => {
    const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, URL);
    expect(init?.result.serverInfo.name).toBe("vein-mcp");

    const tools = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, URL);
    expect(tools?.result.tools.length).toBe(19);

    const metrics = await handleMcpRequest(
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "vein_metrics", arguments: {} } },
      URL
    );
    const metricsParsed = JSON.parse(metrics?.result.content[0].text);
    expect(metricsParsed.metrics.vein_up).toBe(1);

    const status = await handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vein_status", arguments: {} } },
      URL
    );
    const parsed = JSON.parse(status?.result.content[0].text);
    expect(parsed.engine).toBe("vein");
    expect(parsed.language).toBe("blood");

    const sent = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "vein_send_event", arguments: { name: "mcp/ping", data: { ok: true } } },
      },
      URL
    );
    const sentParsed = JSON.parse(sent?.result.content[0].text);
    expect(sentParsed.ids.length).toBe(1);

    const res = await handleMcpRequest(
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "vein://status" } },
      URL
    );
    expect(res?.result.contents[0].mimeType).toBe("application/json");
  });
});
