import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const compile = (...args) => execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", ...args], { stdio: "inherit" });
rmSync("dist", { recursive: true, force: true });
compile("--module", "CommonJS", "--moduleResolution", "node", "--outDir", "dist/cjs",
  "--sourceMap", "false", "--declarationMap", "false");
// Keep the module graph intact so subpaths share error classes and async context.
for (const name of readdirSync("dist/cjs")) {
  const path = "dist/cjs/" + name;
  const source = readFileSync(path, "utf8").replace(/"(\.\/[^"]+)\.js"/g, '"$1.cjs"');
  writeFileSync(path.replace(/\.(js|ts)$/, ".c$1"), source);
  rmSync(path);
}

// Both loaders must see the same classes, middleware cache and AsyncLocalStorage.
const require = createRequire(import.meta.url);
for (const name of readdirSync("dist/cjs").filter(name => name.endsWith(".cjs"))) {
  const path = "./dist/cjs/" + name;
  const exports = Object.keys(require(path));
  // Point ESM types at the same declarations, including class-private members.
  const moduleName = "./cjs/" + name;
  const declarations = [`export * from "${moduleName}";`];
  if (exports.includes("default")) declarations.push(`export { default } from "${moduleName}";`);
  writeFileSync("dist/" + name.replace(/\.cjs$/, ".d.ts"), declarations.join("\n") + "\n");
  // Rollup may unwrap a CommonJS default import to the plugin itself.
  // Read named exports independently of that interop choice.
  const bindings = [`import runtime from "${moduleName}";`];
  if (exports.includes("default")) {
    const named = exports.filter(key => key !== "default");
    bindings.push(`export { ${named.join(", ")} } from "${moduleName}";`,
      "export default runtime.default ?? runtime;");
  } else {
    bindings.push(...exports.map(key => `export const ${key} = runtime.${key};`));
  }
  writeFileSync("dist/" + name.replace(/\.cjs$/, ".js"), bindings.join("\n") + "\n");
}
