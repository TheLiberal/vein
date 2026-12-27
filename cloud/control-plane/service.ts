import { reserve, region } from "./plans";
import { audit } from "./audit";
import type { LeaseStore } from "./quorum";
import { createHmac } from "node:crypto";
import type { DB, Query } from "./db";
import { cellToken, digest, sign, sealEventKey } from "../route";
export function requireThat(ok: unknown, status = 409): asserts ok {
  if (!ok) throw new Response(null, { status });
}
export const uuid = () => crypto.randomUUID();
export const isId = (s: string) =>
  typeof s === "string" &&
  /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
export class Service {
  constructor(
    readonly db: DB,
    readonly root: string,
    readonly signer: string,
    readonly hosts: Record<string, string>,
    readonly slots = 254,
    readonly simulate = false,
    readonly quorum?: LeaseStore,
  ) {
    requireThat(
      root.length >= 32 && signer.length >= 32 && root !== signer && hosts.iad,
      500,
    );
  }
  derive(label: string) {
    return createHmac("sha256", this.root).update(label).digest("hex");
  }
  async credit(owner: string, cents: number, reference: string) {
    requireThat(Number.isSafeInteger(cents) && cents > 0, 400);
    return this.db.transaction(async (q) => {
      const rows = await q(
        "insert into billing_ledger values($1,$2,$3) on conflict do nothing returning reference",
        [reference, owner, cents],
      );
      if (rows.length)
        await q("update accounts set balance=balance+$2 where id=$1", [
          owner,
          cents,
        ]);
    });
  }
  private async capacity(q: Query, host: string, replacing?: string) {
    await q("select pg_advisory_xact_lock(779103)");
    const [pool] = await q(
      "select count(*) used from cell_placement join epochs using(tenant,epoch) where host=$1 and tenant is distinct from $2::uuid",
      [host, replacing ?? null],
    );
    requireThat(Number(pool.used) < this.slots, 503);
  }
  async provision(
    owner: string,
    name: string,
    operation: string,
    actor = "bootstrap",
    placement?: string,
  ) {
    const host = region(placement);
    requireThat(Object.hasOwn(this.hosts, host), 400);
    requireThat(
      isId(operation) &&
        typeof name === "string" &&
        /^[\w -]{1,48}$/.test(name),
      400,
    );
    const tenant = await this.db.transaction((q) =>
      this.reserve(q, owner, name, operation, actor, host),
    );
    return { tenant, token: await this.snapshot(tenant) };
  }
  async reserveImport(
    owner: string,
    operation: string,
    actor: string,
    host: string,
  ) {
    requireThat(isId(operation) && Object.hasOwn(this.hosts, host), 400);
    return this.db.transaction(async (q) => {
      const cell = await this.reserve(
        q,
        owner,
        "import-" + operation,
        operation,
        actor,
        host,
      );
      await q(
        "insert into environments(cell,workspace,kind,concurrency,per_minute,revision) values($1,$1,'production',300,300,$2) on conflict(cell) do nothing",
        [cell, uuid()],
      );
      return cell;
    });
  }
  async reserve(
    q: Query,
    owner: string,
    name: string,
    operation: string,
    actor = "bootstrap",
    host = "iad",
  ) {
    await q("select id from accounts where id=$1 for update", [owner]);
    const [prior] = await q(
      "select t.*,e.host from tenants t join epochs e on t.id=e.tenant and e.epoch=1 where owner=$1 and operation=$2",
      [owner, operation],
    );
    if (prior) {
      requireThat(
        prior.host === host &&
          prior.name === name &&
          prior.reservation !== "released",
      );
      return prior.id;
    }
    const funding = await reserve(q, owner);
    await this.capacity(q, host);
    const id = uuid();
    if (funding === "prepaid")
      await q("insert into billing_ledger values($1,$2,-2900)", [
        "reserve:" + id,
        owner,
      ]);
    await q(
      "insert into tenants(id,owner,name,operation,funding) values($1,$2,$3,$4,$5)",
      [id, owner, name, operation, funding],
    );
    if (this.simulate)
      await q("update tenants set reservation='captured' where id=$1", [id]);
    await q("insert into epochs values($1,1,$2)", [id, host]);
    await q("insert into cell_placement values($1,1)", [id]);
    await audit(q, owner, actor, "provision", id);
    return id;
  }
  async releaseExpired() {
    const stale = await this.db.query(
      "select id,owner from tenants where reservation='held' and reserved_at<now()-interval '15 minutes' limit 100",
    );
    for (const { id, owner } of stale)
      await this.db.transaction(async (q) => {
        await q("select id from accounts where id=$1 for update", [owner]);
        const [t] = await q(
          "select reservation,funding from tenants where id=$1 for update",
          [id],
        );
        if (t.reservation !== "held") return;
        if (
          (
            await q(
              "select 1 from leases where tenant=$1 and expires>clock_timestamp()",
              [id],
            )
          ).length
        )
          return;
        await this.quorum?.seal(id, 1);
        await q("update tenants set reservation='released' where id=$1", [id]);
        await q("delete from cell_placement where tenant=$1", [id]);
        if (t.funding !== "prepaid") return;
        await q("insert into billing_ledger values($1,$2,2900)", [
          "release:" + id,
          owner,
        ]);
        await q("update accounts set balance=balance+2900 where id=$1", [
          owner,
        ]);
      });
  }
  async snapshot(id: string) {
    const [r] = await this.db.query(
      `select t.credential_version version,p.epoch,e.host,
 coalesce(json_agg(k.digest) filter(where k.digest is not null),'[]') keys
 from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch)
 left join api_keys k on k.tenant=t.id and k.revoked_at is null where t.id=$1
 group by t.id,p.epoch,e.host`,
      [id],
    );
    requireThat(r, 404);
    return sign(
      {
        tenant: id,
        version: r.version,
        epoch: r.epoch,
        keys: r.keys,
        origin: this.hosts[r.host],
        expires: Date.now() + 30000,
      },
      this.signer,
    );
  }
  async changeKey(
    owner: string,
    id: string,
    revoke?: string,
    invalidate?: (version: number) => Promise<void>,
    actor = "bootstrap",
  ) {
    return this.db.transaction(async (q) => {
      const [t] = await q(
        "select * from tenants where id=$1 and owner=$2 and not exists(select from environments where cell=$1 and archived is not null) for update",
        [id, owner],
      );
      requireThat(t, 404);
      requireThat(t.reservation === "captured", 425);
      const keyId = revoke ?? uuid();
      const key = await sealEventKey(
        id + "." + this.derive("api:" + keyId),
        this.signer,
      );
      if (revoke !== undefined) {
        requireThat(isId(revoke), 400);
        const [old] = await q(
          "select revoked_at from api_keys where tenant=$1 and id=$2",
          [id, keyId],
        );
        requireThat(old, 404);
        if (old.revoked_at) return { version: t.credential_version };
        // Advance the journal floor before committing. A failed push leaves an explicitly retryable operation.
        await invalidate?.(t.credential_version + 1);
        await q("update api_keys set revoked_at=now() where id=$1", [keyId]);
      } else {
        const [n] = await q(
          "select count(*) n from api_keys where tenant=$1 and revoked_at is null",
          [id],
        );
        requireThat(n.n < 32);
        await q(
          "insert into api_keys(id,tenant,digest,credential_version) values($1,$2,$3,$4)",
          [keyId, id, await digest(key), t.credential_version + 1],
        );
      }
      await q(
        "update tenants set credential_version=credential_version+1 where id=$1",
        [id],
      );
      await audit(q, owner, actor, revoke ? "revoke" : "issue", keyId);
      return {
        version: t.credential_version + 1,
        key: revoke ? undefined : key,
        keyId,
      };
    });
  }
  async locked(q: Query, id: string, renewal = false) {
    const [r] = await q(
      `select t.owner,p.epoch,e.host,t.credential_version version,(t.reservation='held' and t.reserved_at<clock_timestamp()-interval '15 minutes') timed_out from tenants t join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch) where t.id=$1 and not exists(select from environments where cell=t.id and archived is not null) for update of ${renewal ? "p" : "t,p"}`,
      [id],
    );
    requireThat(r, 404);
    return r;
  }
  // The backup broker attests that the old prefix can no longer be written.
  async retire(id: string, epoch: number, destination: string) {
    requireThat(Object.hasOwn(this.hosts, destination), 400);
    return this.db.transaction(async (q) => {
      const r = await this.locked(q, id);
      requireThat(r.epoch === epoch);
      requireThat(
        !(
          await q(
            "select 1 from leases where tenant=$1 and expires>clock_timestamp()",
            [id],
          )
        ).length,
      );
      await this.quorum?.seal(id, epoch);
      await q(
        "insert into recovery(tenant,epoch,destination) values($1,$2,$3) on conflict do nothing",
        [id, epoch, destination],
      );
      requireThat(
        (
          await q(
            "select 1 from recovery where tenant=$1 and epoch=$2 and destination=$3",
            [id, epoch, destination],
          )
        ).length,
      );
    });
  }
  async staged(
    id: string,
    epoch: number,
    host: string,
    lineage: string,
    sha: string,
  ) {
    requireThat(
      lineage === this.derive("lineage:" + id) &&
        typeof sha === "string" &&
        /^[a-f0-9]{64}$/.test(sha),
      400,
    );
    requireThat(
      (
        await this.db.query(
          "update recovery set staged_digest=$4 where tenant=$1 and epoch=$2 and destination=$3 and (staged_digest is null or staged_digest=$4) returning tenant",
          [id, epoch, host, sha],
        )
      ).length,
    );
  }
  async attest(
    id: string,
    epoch: number,
    host: string,
    sha: string,
    txid: string,
    after: number,
  ) {
    requireThat(
      typeof sha === "string" &&
        /^[a-f0-9]{64}$/.test(sha) &&
        typeof txid === "string" &&
        /^[a-f0-9]{16}$/.test(txid) &&
        Number.isSafeInteger(after) &&
        after >= 0,
    );
    requireThat(
      (
        await this.db.query(
          "update recovery set verified_digest=$4,restored_txid=$5,replay_after=$6 where tenant=$1 and epoch=$2 and destination=$3 and staged_digest=$4 and (verified_digest is null or (restored_txid=$5 and replay_after=$6)) returning tenant",
          [id, epoch, host, sha, txid, after],
        )
      ).length,
    );
  }
  async promote(
    id: string,
    epoch: number,
    host: string,
    version: number,
    sha?: string,
    txid?: string,
  ) {
    requireThat(Object.hasOwn(this.hosts, host), 400);
    return this.db.transaction(async (q) => {
      const r = await this.locked(q, id);
      requireThat(epoch === r.epoch && version === r.version);
      const [floor] = await q(
        "select verified_txid from cell_placement where tenant=$1",
        [id],
      );
      if (floor.verified_txid)
        requireThat(
          typeof txid === "string" &&
            /^[a-f0-9]{16}$/.test(txid) &&
            txid >= floor.verified_txid,
        );
      if (this.quorum)
        requireThat(
          typeof sha === "string" &&
            (
              await q(
                "select 1 from recovery where tenant=$1 and epoch=$2 and staged_digest=$3 and verified_digest=$3 and restored_txid=$4",
                [id, epoch, sha, txid],
              )
            ).length,
        );

      requireThat(
        !(
          await q(
            "select 1 from leases where tenant=$1 and expires>clock_timestamp()",
            [id],
          )
        ).length,
      );
      requireThat(
        (
          await q(
            "select 1 from recovery where tenant=$1 and epoch=$2 and destination=$3 and staged_digest is not null",
            [id, epoch, host],
          )
        ).length,
      );
      await this.capacity(q, host, id);
      await q("insert into epochs values($1,$2,$3)", [id, epoch + 1, host]);
      await q(
        "update cell_placement set epoch=$2,backup_at=null,verified_txid=null where tenant=$1",
        [id, epoch + 1],
      );
      await audit(q, r.owner, "operator", "promote", id);
      return epoch + 1;
    });
  }
  async bootstrap(id: string, session: string, host: string) {
    const rows = await this.db.query(
      `insert into bootstraps(tenant,session) select l.tenant,l.session from leases l join epochs e using(tenant,epoch) join cell_placement p using(tenant,epoch) where l.tenant=$1 and l.session=$2 and l.epoch=1 and not l.ready and l.expires>clock_timestamp() and e.host=$3 on conflict(tenant) do update set session=excluded.session where bootstraps.session=excluded.session returning tenant`,
      [id, session, host],
    );
    requireThat(rows.length);
  }
  async heartbeat(
    id: string,
    host: string,
    epoch: number,
    session: string,
    ready = false,
    pending?: string,
  ) {
    requireThat(isId(session) && (pending === undefined || isId(pending)), 400);
    const proof = pending ? await digest(pending) : null;
    return this.db.transaction(async (q) => {
      const r = await this.locked(q, id, true);
      requireThat(r.host === host && r.epoch === epoch && !r.timed_out);
      requireThat(
        !(
          await q("select 1 from recovery where tenant=$1 and epoch=$2", [
            id,
            epoch,
          ])
        ).length,
      );
      const [lease] = await q(
        `insert into leases(tenant,epoch,session,expires,pending_digest) values($1,$2,$3,clock_timestamp()+interval '15 seconds',$5)
 on conflict(tenant) do update set epoch=excluded.epoch,session=excluded.session,expires=excluded.expires,pending_digest=case when leases.epoch=excluded.epoch then leases.pending_digest else excluded.pending_digest end,ready=case when leases.epoch=excluded.epoch then leases.ready else false end
 where leases.epoch<excluded.epoch or (leases.session=excluded.session and (leases.expires>clock_timestamp() or $4))
 returning epoch,ready,pending_digest`,
        [id, epoch, session, !!this.quorum, proof],
      );
      requireThat(lease);
      // A lost ready response is ambiguous. Only an unconsumed local
      // launch proof may retry before the supervisor admits traffic.
      const retry = proof !== null && lease.pending_digest === proof;
      requireThat(!this.quorum || !lease.ready || ready || retry);
      await this.quorum?.claim(id, epoch, host, session, !lease.ready || retry);
      if (ready) await q("update leases set ready=true where tenant=$1", [id]);
      if (ready)
        await q(
          "update tenants set reservation='captured' where id=$1 and reservation='held'",
          [id],
        );
      const secret = (role: string) => this.derive(role + ":" + id);
      return {
        epoch,
        version: r.version,
        ingress: await cellToken(id, epoch, this.signer),
        signing: secret("signing"),
        event: secret("event:" + epoch),
        admin: secret("admin:" + epoch),
        lineage: secret("lineage"),
      };
    });
  }
}
