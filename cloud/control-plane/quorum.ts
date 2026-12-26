import type { DB } from "./db";
export interface LeaseStore {
  claim(
    id: string,
    epoch: number,
    host: string,
    session: string,
    starting?: boolean,
  ): Promise<void>;
  renew(
    id: string,
    epoch: number,
    host: string,
    session: string,
  ): Promise<void>;
  verify(
    id: string,
    epoch: number,
    host: string,
    session: string,
  ): Promise<void>;
  seal(id: string, epoch: number): Promise<void>;
}
// A sealed vote is permanent for this epoch. Only catalog-locked claims
// may advance an epoch. A renewal needs two live votes before repairing a minority.
export class Quorum implements LeaseStore {
  constructor(private voters: DB[]) {
    if (voters.length !== 3 || new Set(voters).size !== 3)
      throw Error("three distinct voters required");
  }
  private async majority(sql: string, params: unknown[]) {
    const votes = this.voters.map(async (db) => {
      const rows = await db.query(sql, params);
      if (!rows.length) throw Error("vote refused");
    });
    // Return on two successful votes, without waiting on a partitioned peer.
    const pairs = votes.map((vote, i) =>
      Promise.all([vote, votes[(i + 1) % 3]]),
    );
    await Promise.race([
      Promise.any(pairs),
      Bun.sleep(1500).then(() => {
        throw Error("vote timeout");
      }),
    ]).catch(() => {
      throw new Response(null, { status: 503 });
    });
  }
  claim(
    id: string,
    epoch: number,
    host: string,
    session: string,
    starting = false,
  ) {
    return this.majority(
      `insert into votes values($1,$2,$3,$4,clock_timestamp()+interval '15 seconds',false)
 on conflict(tenant) do update set epoch=$2,host=$3,session=$4,expires=clock_timestamp()+interval '15 seconds',sealed=false
 where (votes.epoch<$2 and votes.expires<=clock_timestamp()) or
 (votes.epoch=$2 and votes.host=$3 and votes.session=$4 and not votes.sealed and ($5 or votes.expires>clock_timestamp())) returning tenant`,
      [id, epoch, host, session, starting],
    );
  }
  async renew(id: string, epoch: number, host: string, session: string) {
    const deadline = new Date(Date.now() + 12000).toISOString();
    await this.majority(
      `update votes set expires=clock_timestamp()+interval '15 seconds' where tenant=$1 and epoch=$2 and host=$3 and session=$4 and not sealed and expires>clock_timestamp() returning tenant`,
      [id, epoch, host, session],
    );
    // Repair an absent/expired minority only under a live majority. Bound the
    // repair by the original round so delayed SQL cannot extend authority.
    for (const voter of this.voters)
      void voter
        .query(
          `insert into votes
 select $1::uuid,$2::integer,$3::text,$4::uuid,$5::timestamptz,false where $5::timestamptz>clock_timestamp()
 on conflict(tenant) do update set epoch=$2,host=$3,session=$4,expires=$5,sealed=false
 where votes.expires<=clock_timestamp() and (votes.epoch<$2 or
 (votes.epoch=$2 and not votes.sealed and votes.host=$3 and votes.session=$4))`,
          [id, epoch, host, session, deadline],
        )
        .catch(() => {});
  }
  verify(id: string, epoch: number, host: string, session: string) {
    return this.majority(
      "select tenant from votes where tenant=$1 and epoch=$2 and host=$3 and session=$4 and not sealed and expires>clock_timestamp()",
      [id, epoch, host, session],
    );
  }
  seal(id: string, epoch: number) {
    return this.majority(
      `insert into votes values($1,$2,'','00000000-0000-0000-0000-000000000000',clock_timestamp(),true)
 on conflict(tenant) do update set epoch=$2,sealed=true where votes.epoch<=$2 and votes.expires<=clock_timestamp() returning tenant`,
      [id, epoch],
    );
  }
}
