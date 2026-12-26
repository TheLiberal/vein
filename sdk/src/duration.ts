const unitMs = new Map<string, number>([
  ["ms", 1], ["", 1],
  ...["s", "sec", "secs", "second", "seconds"].map(u => [u, 1000] as const),
  ...["m", "min", "mins", "minute", "minutes"].map(u => [u, 60000] as const),
  ...["h", "hr", "hrs", "hour", "hours"].map(u => [u, 3600000] as const),
  ...["d", "day", "days"].map(u => [u, 86400000] as const),
  ...["w", "wk", "wks", "week", "weeks"].map(u => [u, 604800000] as const),
]);

export function durationMs(text: string): number | undefined {
  const part = /([0-9]+(?:\.[0-9]+)?|\.[0-9]+)[ \t]*([a-z]*)[ \t]*/y;
  let ms = 0;
  while (part.lastIndex < text.length) {
    const match = part.exec(text);
    const scale = match && unitMs.get(match[2]);
    if (!match || !scale || text[part.lastIndex] === ".") return undefined;
    ms += Number(match[1]) * scale;
  }
  if (!text || !Number.isSafeInteger(Math.round(ms))) return undefined;
  return ms;
}
