#!/usr/bin/env bun
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

process.chdir(resolve(import.meta.dir, ".."));
const [, , version, ...extra] = process.argv;
// Same SemVer subset as .github/release/validate.sh (also a Docker tag).
const num = "(?:0|[1-9][0-9]*)";
const id = `(?:${num}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const valid = new RegExp(`^${num}\\.${num}\\.${num}(?:-${id}(?:\\.${id})*)?$`);
if (!version || extra.length || version.length > 128 || !valid.test(version)) {
  throw new Error("Usage: bun scripts/bump-version.ts <version> (SemVer without build metadata)");
}

const dir = ".bump-version.lock";
mkdirSync(dir);
let keepBackups = false;
try {
  bump();
} finally {
  if (!keepBackups) rmSync(dir, { recursive: true });
}

function bump() {
  const old = JSON.parse(readFileSync("sdk/package.json", "utf8")).version;
  if (typeof old !== "string" || !valid.test(old)) throw new Error("Invalid SDK version");
  const targets: Record<string, string[]> = {
    "sdk/package.json": ['"version": "@"'],
    "sdk/src/version.ts": ['SDK_VERSION = "@"'],
    "cli/package.json": ['"version": "@"'],
    "cli/src/cli.ts": ['return "@";'],
    "cli/src/mcp.ts": ['return "@";'],
    "cloud/Dockerfile.pool": ["FROM ghcr.io/theliberal/vein:@ AS vein-bin"],
    "engine/main.blood": ['"blood-@"', '"vein @ (blood'],
    "engine/executor.blood": ['"vein:v@"'],
  };

  // Validate every marker before writing. Stage on the same filesystem for
  // atomic per-file renames and restore committed files on a failed rename.
  const changes = Object.entries(targets).map(([path, markers], i) => {
    const before = readFileSync(path, "utf8");
    let after = before;
    for (const marker of markers) {
      const expected = marker.replace("@", old);
      if (after.split(expected).length !== 2) throw new Error(`${path}: expected exactly one ${expected}`);
      after = after.replace(expected, marker.replace("@", version));
    }
    return { path, before, after, i };
  });
  const committed: typeof changes = [];
  try {
    for (const { before, after, i } of changes) {
      writeFileSync(`${dir}/old-${i}`, before);
      writeFileSync(`${dir}/new-${i}`, after);
    }
    for (const change of changes) {
      renameSync(`${dir}/new-${change.i}`, change.path);
      committed.push(change);
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const { path, i } of committed.reverse()) {
      try {
        renameSync(`${dir}/old-${i}`, path);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      keepBackups = true;
      throw new AggregateError([error, ...failures], `Rollback incomplete. Backups retained in ${dir}`);
    }
    throw error;
  }
  console.log(`Vein ${old} → ${version}`);
}
