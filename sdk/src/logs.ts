import { _currentAsyncCtx } from "./async-scope.js";

const sensitive =
  /authorization|cookie|secret|password|passwd|token|api[-_]?key|credential|private[-_]?key|signature/i;
function redact(text: string) {
  return text
    .slice(0, 4096)
    .replace(/\b(Bearer|Basic)\s+[^\s,;"]+/gi, "$1 [REDACTED]")
    .replace(
      /(["']?[\w-]*(?:authorization|cookie|secret|password|passwd|token|api[-_]?key|credential|private[-_]?key|signature)[\w-]*["']?\s*[:=]\s*)[^\r\n]*/gi,
      "$1[REDACTED]",
    );
}

// Walk a bounded number of own data properties. Never invoke getters or toJSON.
function clean(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redact(value);
  if (!value || typeof value !== "object") return typeof value === "bigint" ? String(value) : value;
  if (depth >= 3) return "[...]";
  if (value instanceof Error) {
    const message = Object.getOwnPropertyDescriptor(value, "message")?.value;
    return typeof message === "string" ? redact(message) : "[Error]";
  }
  const out = Array.isArray(value) ? [] : Object.create(null);
  for (const key of Object.keys(value).slice(0, 10)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (Array.isArray(value) && !/^[0-9]$/.test(key)) continue;
    if (field && "value" in field)
      out[key.slice(0, 128)] = sensitive.test(key) ? "[REDACTED]" : clean(field.value, depth + 1);
  }
  return out;
}

export function turnLogs() {
  const entries: string[] = [];
  let size = 2;
  let truncated = false;
  let full = false;
  return {
    capture(level: string, args: unknown[]) {
      if (full || !["info", "debug", "warn", "error"].includes(level)) return;
      try {
        const first = clean(args[0]);
        const text = typeof first === "string" ? first : (JSON.stringify(first) ?? "");
        const bytes = new TextEncoder().encode(text);
        if (bytes.length > 4096 || (typeof args[0] === "string" && args[0].length > 4096)) truncated = true;
        const message = new TextDecoder().decode(bytes.subarray(0, 4096)).replace(/\uFFFD$/, "");
        const rest = args.slice(1, 5).map((v, i) =>
          typeof args[i] === "string" && sensitive.test(args[i]) && typeof v === "string" ? "[REDACTED]" : clean(v),
        );
        const meta = rest.length === 1 ? rest[0] : rest.length ? rest : null;
        const record = {
          ts: Date.now(),
          level,
          stepId: _currentAsyncCtx()?.executingStep?.id ?? null,
          message,
          meta: (JSON.stringify(meta)?.length ?? 0) <= 1024 ? (meta ?? null) : "[...]",
        };
        const encode = () => JSON.stringify(record).replace(/[^\x20-\x7e]/g,
          (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
        let entry = encode();
        // Non-ASCII characters expand to six bytes in the header.
        while (entry.length > 6141 && record.message.length > 1) {
          truncated = true;
          record.message = record.message.slice(0, Math.floor(record.message.length / 2));
          entry = encode();
        }
        if (entries.length >= 100 || size + entry.length + 1 > 6144) full = truncated = true;
        else {
          entries.push(entry);
          size += entry.length + 1;
        }
      } catch {
        /* Diagnostics cannot fail a turn. */
      }
    },
    headers(): Record<string, string> {
      return entries.length || truncated
        ? { "X-Vein-Logs": "[" + entries.join(",") + "]", ...(truncated && { "X-Vein-Logs-Truncated": "true" }) }
        : {};
    },
  };
}
