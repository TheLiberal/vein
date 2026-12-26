import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));
function run(command, args, cwd = import.meta.dirname) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

// Release uses npm pack. Keep its archive and dependency tree separate from Bun's.
for (const packer of ["bun", "npm"]) {
  const consumer = mkdtempSync(join(tmpdir(), "vein-consumer-"));
  const fileName = packer === "bun" ? "sdk.tgz" : `vein-dev-sdk-${pkg.version}.tgz`;
  const archive = join(consumer, fileName);
  try {
    if (packer === "bun") run("bun", ["pm", "pack", "--filename", archive]);
    else run("npm", ["pack", "--pack-destination", consumer]);
    run(join(import.meta.dirname, "node_modules/.bin/publint"), ["--strict", archive]);
    run(join(import.meta.dirname, "node_modules/.bin/attw"), [archive]);
    writeFileSync(join(consumer, "package.json"), '{"private":true}');
    run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "./" + fileName], consumer);

    // Separate consumers prevent one loader's module cache from masking a broken entry.
    const symbols = { ".": "Inngest", "./node": "createServer", "./test": "TestEngine" };
    for (const name of ["next", "express", "hono", "edge", "bun", "cloudflare", "fastify", "lambda", "sveltekit"]) {
      symbols["./" + name] = "serve";
    }
    const keys = new Set([...Object.keys(symbols), ...Object.keys(pkg.exports)]);
    const paths = Object.fromEntries([...keys].map(key => [pkg.name + key.slice(1), symbols[key] ?? null]));
    writeFileSync(join(consumer, "paths.json"), JSON.stringify(paths));
    copyFileSync(new URL("./smoke-consumer.cjs", import.meta.url), join(consumer, "check.cjs"));
    writeFileSync(join(consumer, "smoke.cjs"), 'require("./check.cjs")().catch(e => { console.error(e); process.exitCode = 1; });');
    const names = Object.keys(paths).map(path => JSON.stringify(path));
    const imports = names.map((name, i) => `import * as m${i} from ${name};`);
    const entries = names.map((name, i) => `${name}: m${i}`);
    imports.push(`import smoke from "./check.cjs"; await smoke({${entries.join(",")}});`);
    writeFileSync(join(consumer, "smoke.mjs"), imports.join("\n"));
    for (const file of ["smoke.mjs", "smoke.cjs"]) {
      for (const runtime of ["node", "bun"]) {
        console.log(runtime, file, keys.size, "exports");
        run(runtime, [file], consumer);
      }
    }
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}
