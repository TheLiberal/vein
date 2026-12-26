export const retentionSeconds = 7 * 86400;
export function alarms(pending: number, bytes: number) {
  return { backlog: pending >= 10000, storage: bytes >= 1024 ** 3 };
}
