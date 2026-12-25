import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const compile = (...args) => execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", ...args], { stdio: "inherit" });
rmSync("dist", { recursive: true, force: true });
compile();
compile("--module", "CommonJS", "--moduleResolution", "node", "--outDir", "dist/cjs",
  "--sourceMap", "false", "--declarationMap", "false");
// Keep the module graph intact so subpaths share error classes and async context.
for (const name of readdirSync("dist/cjs")) {
  const path = "dist/cjs/" + name;
  const source = readFileSync(path, "utf8").replace(/"(\.\/[^"]+)\.js"/g, '"$1.cjs"');
  writeFileSync(path.replace(/\.(js|ts)$/, ".c$1"), source);
  rmSync(path);
}
