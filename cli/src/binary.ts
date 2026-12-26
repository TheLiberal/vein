import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function releaseAsset(os: string, cpu: string) {
  const osMap: Record<string, string> = { linux: "linux", darwin: "darwin" };
  const archMap: Record<string, string> = { x64: "x86_64", arm64: "arm64" };
  const osName = osMap[os];
  const archName = archMap[cpu];
  if (osName === "darwin" && archName === "x86_64") {
    throw new Error("No prebuilt Vein binary for Intel macOS (darwin-x64). Build from source and set VEIN_BIN.");
  }
  if (!osName || !archName) {
    throw new Error(`No prebuilt Vein binary for ${os}/${cpu}. Set VEIN_BIN or build from source.`);
  }

  return `vein-${osName}-${archName}.tar.gz`;
}

export function installBinary(cacheDir: string, tarBuf: Buffer) {
  const cachedBin = join(cacheDir, "vein");
  mkdirSync(cacheDir, { recursive: true });
  const staging = mkdtempSync(join(cacheDir, ".install-"));
  try {
    const tarPath = join(staging, "archive.tar.gz");
    writeFileSync(tarPath, tarBuf);
    execFileSync("tar", ["-xzf", tarPath, "-C", staging]);
    const binary = join(staging, "vein");
    chmodSync(binary, 0o755);
    renameSync(binary, cachedBin);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
