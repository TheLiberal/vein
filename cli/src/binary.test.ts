import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, symlinkSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installBinary, releaseAsset } from "./binary.js";

test("Intel macOS fails before download in both installers", () => {
  expect(() => releaseAsset("darwin", "x64")).toThrow("Intel macOS");
  expect(releaseAsset("darwin", "arm64")).toBe("vein-darwin-arm64.tar.gz");
  const dir = mkdtempSync(join(tmpdir(), "vein-uname-"));
  try {
    writeFileSync(join(dir, "uname"), '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Darwin; else echo x86_64; fi\n', { mode: 0o755 });
    const check = Bun.spawnSync(["sh", join(import.meta.dir, "../../install.sh")], {
      env: { ...process.env, PATH: dir + ":" + process.env.PATH },
    });
    expect(check.exitCode).toBe(1);
    expect(check.stderr.toString()).toContain("Intel macOS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent binary installs publish complete files and clean failed staging areas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vein-cache-"));
  const cache = join(dir, "cache");
  const bin = join(cache, "vein");
  try {
    const payload = "engine".repeat(10000);
    writeFileSync(join(dir, "vein"), payload);
    writeFileSync(join(dir, "other"), "invalid distribution");
    const archive = (file: string) => execFileSync("tar", ["-czf", "-", "-C", dir, file]);
    const file = join(dir, "asset.tar.gz");
    writeFileSync(file, archive("vein"));
    const code = `import { installBinary } from "./binary.ts"; installBinary(${JSON.stringify(cache)}, await Bun.file(${JSON.stringify(file)}).bytes());`;
    const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code], { cwd: import.meta.dir }));
    expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0, 0, 0]);
    expect(() => installBinary(cache, archive("other"))).toThrow();
    expect(readdirSync(cache)).toEqual(["vein"]);
    expect(statSync(bin).mode & 0o777).toBe(0o755);
    expect(readFileSync(bin, "utf8")).toBe(payload);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("packaged start bypasses legacy cache and unversioned global engines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vein-release-"));
  try {
    const src = join(dir, "package", "src");
    cpSync(import.meta.dir, src, { recursive: true });
    symlinkSync(join(import.meta.dir, "../node_modules"), join(dir, "node_modules"), "dir");
    for (const path of [".cache/vein/v0.4.1", ".local/bin"]) {
      mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, path, "vein"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const preload = join(dir, "preload.ts");
    writeFileSync(preload, 'globalThis.fetch = async url => { console.error(String(url)); return new Response("", {status:404}); };');
    const childEnv = { ...process.env, HOME: dir, VEIN_SIGNING_KEY: "private" };
    delete childEnv.VEIN_BIN;
    const child = Bun.spawn([process.execPath, "--preload", preload, join(src, "cli.ts"), "start"], {
      env: childEnv, stderr: "pipe",
    });
    const log = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    const { version } = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
    expect(log).toContain(`/releases/download/v${version}/`);
    expect(log).not.toContain("/v0.4.1/");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
