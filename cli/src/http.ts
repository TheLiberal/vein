import { cloudHeaders, isCloud } from "./cloud.js";

export function adminHeaders(url: string, extra: Record<string, string> = {}): Record<string, string> {
  if (isCloud(url)) return { ...extra, ...cloudHeaders() };
  const token = process.env.VEIN_ADMIN_TOKEN;
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

export class HttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

export async function apiJson(url: string, init: RequestInit = {}): Promise<any> {
  const headers = adminHeaders(url, init.headers as Record<string, string>);
  const response = await fetch(url, { ...init, headers, redirect: "error" });
  if (!response.ok) throw new HttpError(response.status, await response.text().catch(() => response.statusText));
  const body = await response.text();
  return body ? JSON.parse(body) : {};
}

export function queryString(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.toString().replaceAll("+", "%20");
}

// Older engines ignore query parameters and silently return the first 100 rows.
export async function listPage(url: string, signal?: AbortSignal) {
  const page = await apiJson(url, { signal });
  if (!Array.isArray(page?.data) || !Object.hasOwn(page, "nextCursor")) {
    throw new Error("Engine does not support filtered pagination. Upgrade the engine or set VEIN_BIN.");
  }
  return page;
}
