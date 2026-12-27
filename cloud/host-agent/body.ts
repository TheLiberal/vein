// Keep the normal RPC budget even when accepting larger owner snapshots.
export const importLimit = 32 * 1024 * 1024;
export async function readBody(req: Request, limit: number) {
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  return Buffer.concat(chunks, size);
}
