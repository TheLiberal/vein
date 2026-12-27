import { source } from "@/lib/source";

export const revalidate = false;

export function GET() {
  const pages = source.getPages();
  const lines = [
    "# Vein — Zero-GC Durable Execution in Blood",
    "",
    "> Drop-in replacement for Inngest v3. Single ~7 MB Blood + SQLite WAL binary, O(1)-type TypeScript SDK (@vein-dev/sdk), CLI + 23-tool MCP server (@vein-dev/cli), and managed Vein Cloud (https://api.vein.run) with zero-lock-in `vein pull`.",
    "",
    "- [Agent reference](https://vein.run/llms-full.txt)",
    "## Documentation",
    ...pages.map(
      (p) => `- [${p.data.title}](https://vein.run${p.url}): ${p.data.description ?? ""}`,
    ),
    "",
    "## Links",
    "- Homepage: https://vein.run/",
    "- Cloud Console: https://app.vein.run/",
    "- Cloud API: https://api.vein.run/",
    "- GitHub: https://github.com/TheLiberal/vein",
  ];
  return new Response(lines.join("\n") + "\n", {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
