import { Database } from "bun:sqlite";
import { link, mkdtemp, rm } from "node:fs/promises";
import { inspect } from "./backup";

// Only for a retired epoch on intact local storage. Include committed WAL pages,
// leave the old copy untouched, and never replace a staged or running cell.
export async function recoverLocal(
  source: string,
  destination: string,
  id: string,
  lineage: string,
) {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    if (await Bun.file(destination + suffix).exists())
      throw Error("unclean destination");
  inspect(source, id, lineage);
  const dir = await mkdtemp(destination + ".local-");
  try {
    const db = new Database(source, { readwrite: true, create: false });
    try {
      db.run("VACUUM INTO ?", [dir + "/restored.db"]);
    } finally {
      db.close();
    }
    inspect(dir + "/restored.db", id, lineage);
    await link(dir + "/restored.db", destination);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
