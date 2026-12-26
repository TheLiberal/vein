import { Database } from "bun:sqlite";

// Store only after successful engine commit. A crash in between can cause a
// retry, never a false acknowledgment. Receipts travel with the SQLite backup.
export function receipt(
  file: string,
  id: string,
  digest: string,
  seq: number,
  committed = false,
  previous = seq - 1,
) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run("pragma wal_autocheckpoint=0");
    db.run("pragma busy_timeout=100");
    db.run(
      "create table if not exists cloud_receipts(id text primary key,digest text not null)",
    );
    const old = db
      .query("select digest from cloud_receipts where id=?")
      .get(id) as { digest: string } | null;
    if (old && old.digest !== digest) return "conflict";
    if (!old && !committed) return "pending";
    db.transaction(() => {
      if (!old) db.run("insert into cloud_receipts values(?,?)", [id, digest]);
      if (
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        !Number.isSafeInteger(previous) ||
        previous < 0 ||
        previous >= seq
      )
        return;
      db.run(
        "create table if not exists cloud_replay(seq integer primary key)",
      );
      db.run(
        "insert or ignore into cloud_replay select ? where ?<=coalesce((select max(seq) from cloud_replay),0)",
        [seq, previous],
      );
      db.run(
        "delete from cloud_replay where seq<? and exists(select 1 from cloud_replay where seq=?)",
        [seq, seq],
      );
    })();
    return "delivered";
  } finally {
    db.close();
  }
}
