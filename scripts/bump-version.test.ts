import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const files = [
  "sdk/package.json", "sdk/src/version.ts", "cli/package.json", "cli/src/cli.ts",
  "cli/src/mcp.ts", "engine/main.blood", "engine/executor.blood",
];

test("bump-version updates all release markers together and refuses drift", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vein-version-"));
  const run = (version: string) => Bun.spawnSync([process.execPath, "scripts/bump-version.ts", version], { cwd }).exitCode;
  const snapshot = () => files.map(file => readFileSync(join(cwd, file), "utf8"));
  try {
    for (const file of [...files, "scripts/bump-version.ts"]) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      copyFileSync(join(import.meta.dir, "..", file), join(cwd, file));
    }
    const before = snapshot();
    const current = JSON.parse(before[0]!).version;
    const next = "42.0.0-rc.3";
    for (const invalid of ["1.0", "01.2.3", "1.2.3-01", "1.2.3+meta"]) {
      expect(run(invalid)).not.toBe(0);
    }
    expect(snapshot()).toEqual(before);
    expect(run(next)).toBe(0);
    const bumped = snapshot();
    for (const file of bumped) expect(file).toContain(next);
    expect(bumped[files.indexOf("engine/main.blood")]!.split(next)).toHaveLength(3);
    expect(run(current)).toBe(0);
    expect(snapshot()).toEqual(before);

    writeFileSync(join(cwd, "engine/executor.blood"), "missing wire version");
    const drift = snapshot();
    expect(run(next)).not.toBe(0);
    expect(snapshot()).toEqual(drift);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
