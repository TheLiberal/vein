import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function cloudOrigin() {
  const url = new URL(process.env.VEIN_CLOUD_URL || "https://api.vein.run");
  if (url.origin === "null" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw Error("Invalid VEIN_CLOUD_URL origin");
  return url.origin;
}
const credentials = () => join(homedir(), ".config", "vein", "credentials.json");

export function isCloud(url: string) {
  const target = new URL(url);
  if (target.hostname !== "api.vein.run") {
    const configured = process.env.VEIN_CLOUD_URL;
    if (!configured || !URL.canParse(configured) || target.origin !== new URL(configured).origin) return false;
  }
  if (
    target.origin !== cloudOrigin() ||
    target.username ||
    target.password ||
    (target.protocol !== "https:" &&
      !(target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)))
  ) {
    throw Error("Invalid Vein Cloud origin");
  }
  return true;
}

function identity() {
  const key = process.env.VEIN_API_KEY;
  if (key !== undefined) {
    const match = /^vein_(?:ro|rw)_([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})_[\w-]{43}$/.exec(key);
    if (!match) throw Error("Invalid VEIN_API_KEY");
    return { token: key, tenant: match[1], origin: cloudOrigin() };
  }
  let token = process.env.VEIN_CLOUD_TOKEN;
  let tenant = process.env.VEIN_TENANT_ID ?? process.env.VEIN_CLOUD_TENANT_ID;
  if (token === undefined && tenant === undefined) {
    const fd = openSync(credentials(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.())
        throw Error("Expected private Vein credentials (0600)");
      let saved;
      try {
        saved = JSON.parse(readFileSync(fd, "utf8"));
      } catch {
        throw Error("Invalid Vein credentials file");
      }
      if (saved.origin !== cloudOrigin()) throw Error("Login belongs to another Cloud origin");
      ({ token, tenant } = saved);
    } finally {
      closeSync(fd);
    }
  }
  if (
    typeof token !== "string" ||
    !/^\S+$/.test(token) ||
    typeof tenant !== "string" ||
    !/^[\w-]{1,128}$/.test(tenant)
  )
    throw Error("Set VEIN_CLOUD_TOKEN and VEIN_TENANT_ID together");
  return { token, tenant, origin: cloudOrigin() };
}

let session: ReturnType<typeof identity> | undefined;
export function pinCloudSession(url: string) {
  if (isCloud(url)) session = identity();
}

export function cloudHeaders() {
  const { token, tenant, origin } = session ?? identity();
  if (origin !== cloudOrigin()) throw Error("Cloud origin changed during session");
  return { Authorization: "Bearer " + token, "X-Vein-Tenant-Id": tenant };
}

export async function login(url: string) {
  if (!isCloud(url) || (!process.env.VEIN_CLOUD_TOKEN && !process.env.VEIN_API_KEY))
    throw Error("Set VEIN_CLOUD_TOKEN and VEIN_TENANT_ID for Cloud login");
  const data = identity();
  const file = credentials();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const dir = await lstat(dirname(file));
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o022)
    throw Error("Unsafe credentials directory");
  const tmp = file + "." + randomUUID();
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify(data));
    await fd.sync();
    await rename(tmp, file);
  } finally {
    await fd.close();
    await rm(tmp, { force: true });
  }
}

export async function pull(url: string, out: string) {
  if (!isCloud(url)) throw Error("Expected Vein Cloud URL");
  const file = resolve(out);
  const checkDestination = async () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        await lstat(file + suffix);
      } catch (e: any) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      throw Error("Snapshot destination or SQLite sidecar already exists");
    }
  };
  await checkDestination();
  const response = await fetch(cloudOrigin() + "/v1/snapshot", { headers: cloudHeaders(), redirect: "error" });
  if (response.status !== 200 || !response.body)
    throw Error("Snapshot download failed (HTTP " + response.status + ")");
  const tmp = file + "." + randomUUID();
  const fd = await open(tmp, "wx+", 0o600);
  try {
    const hash = createHash("sha256");
    const reader = response.body.getReader();
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      hash.update(chunk);
      await fd.writeFile(chunk);
    }
    await fd.sync();
    const header = Buffer.alloc(16);
    const { bytesRead } = await fd.read(header, 0, 16, 0);
    if (
      bytesRead !== 16 ||
      hash.digest("hex") !== response.headers.get("x-vein-sha256") ||
      header.toString() !== "SQLite format 3\0"
    )
      throw Error("Invalid or incomplete SQLite snapshot");
    await checkDestination();
    await link(tmp, file);
  } finally {
    await fd.close();
    await rm(tmp, { force: true });
  }
}
