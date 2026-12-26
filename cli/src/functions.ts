import { apiJson } from "./http.js";

type Registration = {
  id: string;
  name?: string;
  retries?: number;
  appId?: string;
  env?: string;
  triggers?: { event?: string; cron?: string }[];
};

export async function registry(api: string, signal?: AbortSignal): Promise<Registration[]> {
  const result = await apiJson(api + "/v1/functions", { signal });
  if (!Array.isArray(result?.data) || result.nextCursor != null) {
    throw new Error("Expected a complete function registry");
  }
  return result.data;
}

// The engine returns the full registry in ID order. Offsets apply after filtering.
export async function functionPage(api: string, options: {
  search?: string; limit?: number; cursor?: string; compact?: boolean;
}, signal?: AbortSignal) {
  const { limit = 25, cursor, compact, search = "" } = options;
  const offset = Number(cursor ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid limit (1–100)");
  if (cursor !== undefined && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(offset))) {
    throw new Error("Invalid function cursor");
  }
  const q = search.toLowerCase();
  const functions = (await registry(api, signal)).filter(f =>
    !q || f.id.toLowerCase().includes(q) || f.name?.toLowerCase().includes(q));
  // The engine orders by ID only. Break ties across environments after a re-sync.
  const compare = (a = "", b = "") => a < b ? -1 : a > b ? 1 : 0;
  functions.sort((a, b) => compare(a.id, b.id) || compare(a.env, b.env) || compare(a.appId, b.appId));
  const rows = functions.slice(offset, offset + limit);
  return {
    data: compact ? rows.map<Registration>(({ id, name, appId, env, triggers }) => ({
      id, name, appId, env,
      triggers: Array.isArray(triggers) ? triggers.flatMap(t => {
        const event = typeof t?.event === "string" ? t.event : undefined;
        const cron = typeof t?.cron === "string" ? t.cron : undefined;
        return event !== undefined || cron !== undefined ? [{ event, cron }] : [];
      }) : [],
    })) : rows,
    total: functions.length,
    nextCursor: offset + limit < functions.length ? String(offset + limit) : null,
  };
}

export async function noMatchingTrigger(api: string, name: string, env: string, signal: AbortSignal) {
  // Older engines omit env. Treat unknown registrations as potential matches.
  const functions = await registry(api, signal);
  return functions.every(f => (f.env && f.env !== env) ||
    (Array.isArray(f.triggers) && f.triggers.every(t =>
      typeof t?.event === "string" ? t.event !== name : typeof t?.cron === "string")));
}
