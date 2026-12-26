import { audit } from "./audit";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { Service, requireThat, isId, uuid } from "./service";
import type { Query } from "./db";
import { digest } from "../route";

export function matches(
  raw: Uint8Array | string,
  key: string | Buffer,
  signature: string,
  algorithm = "sha256",
  encoding: "hex" | "base64" = "hex",
) {
  const expected = createHmac(algorithm, key).update(raw).digest(encoding);
  return (
    signature.length === expected.length &&
    /^[\x21-\x7e]+$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  );
}
function headers(input: unknown = {}) {
  requireThat(
    input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      Object.keys(input).length <= 12,
    400,
  );
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    requireThat(
      /^(authorization|x-[a-z0-9-]{1,60})$/i.test(k) &&
        !/^x-(vein|inngest|forwarded|slot|http-method|original|rewrite)(-|$)/i.test(
          k,
        ) &&
        typeof v === "string" &&
        /^[ -~]{1,2048}$/.test(v),
      400,
    );
    out[k.toLowerCase()] = v;
  }
  return out;
}
function endpoint(url: string) {
  requireThat(
    typeof url === "string" && url.length <= 2048 && URL.canParse(url),
    400,
  );
  const u = new URL(url);
  requireThat(
    u.protocol === "https:" && !u.port && !u.username && !u.password && !u.hash,
    400,
  );
  return u.href;
}
function limit(value: number, max = 300) {
  requireThat(Number.isInteger(value) && value >= 1 && value <= max, 400);
  return value;
}
export class Environments {
  constructor(
    readonly service: Service,
    readonly send: (
      url: string,
      init: RequestInit,
    ) => Promise<Response> = fetch,
    readonly invalidate?: (tenant: string, version: number) => Promise<void>,
  ) {}
  // Renewals must still work during a catalog outage. Refresh tombstones on each authority.
  draining = new Set<string>();
  get db() {
    return this.service.db;
  }
  seal(label: string, value: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(
      "aes-256-gcm",
      Buffer.from(this.service.derive("config:" + label), "hex"),
      iv,
    );
    return Buffer.concat([
      iv,
      cipher.update(JSON.stringify(value)),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64");
  }
  open(label: string, value: string) {
    const buf = Buffer.from(value, "base64");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(this.service.derive("config:" + label), "hex"),
      buf.subarray(0, 12),
    );
    cipher.setAuthTag(buf.subarray(-16));
    return JSON.parse(
      Buffer.concat([
        cipher.update(buf.subarray(12, -16)),
        cipher.final(),
      ]).toString(),
    );
  }
  async workspace(q: Query, owner: string, id: string) {
    requireThat(isId(id), 400);
    await q("select id from accounts where id=$1 for update", [owner]);
    requireThat(
      (
        await q(
          `select t.id from tenants t join cell_placement p on p.tenant=t.id join orgs o on o.id=t.owner and o.approved where t.owner=$1 and t.id=$2 and reservation='captured' and not exists(select from environments where cell=t.id and workspace<>t.id) for update of t`,
          [owner, id],
        )
      ).length,
      404,
    );
  }
  async manage(owner: string, b: any, actor = "bootstrap") {
    return this.db.transaction(async (q) => {
      await this.workspace(q, owner, b.id);
      await audit(
        q,
        owner,
        actor,
        "environment." +
          (["list", "connect", "prepare", "disconnect"].includes(b.action)
            ? b.action
            : "save"),
        b.id,
      );
      if (b.action === "list")
        return q(
          "select cell,kind,branch,url,concurrency,per_minute,expires,retry_at from environments where workspace=$1 and archived is null",
          [b.id],
        );
      // Trusted CI calls this before building the app. Never send the owner token to a preview.
      if (b.action === "prepare") {
        requireThat(isId(b.hook), 400);
        const [hook] = await q(
          "select id,config from preview_hooks where workspace=$1 and id=$2 for update",
          [b.id, b.hook],
        );
        requireThat(hook, 404);
        const { cell } = await this.save(
          q,
          owner,
          {
            ...this.open(hook.id, hook.config),
            id: b.id,
            kind: "preview",
            branch: b.branch,
          },
          hook.id,
          undefined,
          actor,
        );
        await audit(q, owner, actor, "prepare-preview", cell);
        return { cell, signingKey: this.service.derive("signing:" + cell) };
      }
      if (b.action === "disconnect") {
        requireThat(isId(b.hook), 400);
        await q("delete from preview_hooks where workspace=$1 and id=$2", [
          b.id,
          b.hook,
        ]);
        return {};
      }
      if (b.action === "connect") {
        requireThat(
          ["github", "vercel"].includes(b.provider) &&
            typeof b.secret === "string" &&
            b.secret.length >= 16 &&
            typeof b.project === "string" &&
            b.project.length > 0,
          400,
        );
        // GitHub deployment URLs are user-controlled. Pin an exact owner-configured host or numeric PR template.
        const host = b.hostname ?? "";
        if (b.provider === "github")
          requireThat(
            typeof host === "string" &&
              /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host.replace("{pr}", "1")) &&
              host.length <= 253,
            400,
          );
        const hook = uuid();
        const config = this.seal(hook, {
          secret: b.secret,
          headers: headers(b.headers),
          concurrency: limit(b.concurrency ?? 10),
          perMinute: limit(b.perMinute ?? 60),
        });
        await q("insert into preview_hooks values($1,$2,$3,$4,$5,$6,$7)", [
          hook,
          b.id,
          b.provider,
          b.project,
          host,
          config,
          limit(b.maxNewCells, 100),
        ]);
        return { hook, path: "/deploy/" + hook };
      }
      return this.save(q, owner, b, undefined, undefined, actor);
    });
  }
  async save(
    q: Query,
    owner: string,
    b: any,
    hook?: string,
    stamp?: Date,
    actor = "deployment-hook",
  ) {
    const { id, kind } = b,
      branch = b.branch ?? "";
    requireThat(
      ["production", "staging", "preview"].includes(kind) &&
        (kind === "preview"
          ? typeof branch === "string" && /^[\w./-]{1,200}$/.test(branch)
          : branch === ""),
      400,
    );
    const [existing] = await q(
      "select v.*, (expires<=clock_timestamp() or reservation='released') stale from environments v join tenants t on t.id=v.cell where workspace=$1 and kind=$2 and branch=$3 and archived is null for update of v,t",
      [id, kind, branch],
    );
    if (existing?.stale) await this.archive(q, existing.cell);
    const old = existing?.stale ? undefined : existing;
    if (hook && !stamp && old) {
      await q(
        "update environments set expires=now()+interval '7 days' where cell=$1",
        [old.cell],
      );
      return { cell: old.cell };
    }
    if (stamp && old?.deployed_at) {
      const elapsed = stamp.getTime() - new Date(old.deployed_at).getTime();
      if (elapsed < 0 || (elapsed === 0 && (!old.provisional || b.provisional)))
        return {};
    }
    let cell = old?.cell ?? id;
    if (!old && kind !== "production") {
      if (hook)
        requireThat(
          (
            await q(
              "update preview_hooks set remaining=remaining-1 where id=$1 and remaining>0 returning id",
              [hook],
            )
          ).length,
          402,
        );
      else requireThat(b.reserveCents === 2900, 400);
      cell = await this.service.reserve(
        q,
        owner,
        kind + "-" + uuid(),
        uuid(),
        actor,
      );
    }
    const url = b.url ? endpoint(b.url) : null;
    const rev = uuid();
    await q(
      `insert into environments(cell,workspace,kind,branch,url,sealed_headers,concurrency,per_minute,revision,expires,retry_at,deployed_at)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,case when $3='preview' then now()+interval '7 days' end,case when $5::text is not null then now() end,$10)
 on conflict(cell) do update set url=excluded.url,sealed_headers=excluded.sealed_headers,concurrency=excluded.concurrency,per_minute=excluded.per_minute,revision=excluded.revision,expires=excluded.expires,retry_at=excluded.retry_at,deployed_at=coalesce(excluded.deployed_at,environments.deployed_at)`,
      [
        cell,
        id,
        kind,
        branch,
        url,
        this.seal(cell, headers(b.headers)),
        limit(b.concurrency ?? (kind === "production" ? 300 : 10)),
        limit(b.perMinute ?? (kind === "production" ? 300 : 60)),
        rev,
        stamp?.toISOString() ?? null,
      ],
    );
    await q(
      "update environments set provisional=$2,vercel_hook=$3 where cell=$1",
      [cell, !!b.provisional, hook && b.vercel ? hook : null],
    );
    return { cell, revision: rev };
  }
  async deploy(id: string, req: Request) {
    requireThat(isId(id), 404);
    const [h] = await this.db.query(
      "select h.*,t.owner from preview_hooks h join tenants t on h.workspace=t.id where h.id=$1",
      [id],
    );
    requireThat(h, 404);
    const config = this.open(id, h.config),
      vercel = h.provider === "vercel";
    const raw = await req.bytes(),
      sig =
        req.headers.get(
          vercel ? "x-vercel-signature" : "x-hub-signature-256",
        ) ?? "";
    requireThat(
      vercel
        ? matches(raw, config.secret, sig, "sha1")
        : sig.startsWith("sha256=") &&
            matches(raw, config.secret, sig.slice(7)),
      401,
    );
    const body = decode(raw),
      p = body.payload,
      d = p?.deployment,
      pr = body.pull_request;
    let branch, host, time;
    if (vercel) {
      requireThat(p?.project?.id === h.project, 403);
      if (
        !["deployment.succeeded", "deployment.ready"].includes(body.type) ||
        (p.target != null && p.target !== "preview") ||
        d?.target === "production"
      )
        return;
      branch =
        d?.meta?.githubCommitRef ??
        d?.meta?.gitlabCommitRef ??
        d?.meta?.bitbucketCommitRef;
      host = d?.url;
      time = body.createdAt;
      requireThat(
        typeof host === "string" && /^[a-z0-9-]+\.vercel\.app$/.test(host),
        400,
      );
    } else {
      requireThat(body.repository?.full_name === h.project, 403);
      if (pr) {
        if (
          !["opened", "reopened", "synchronize"].includes(body.action) ||
          pr.head?.repo?.full_name !== h.project
        )
          return;
        requireThat(Number.isSafeInteger(pr.number) && pr.number > 0, 400);
        branch = pr.head.ref;
        host = h.hostname.replace("{pr}", String(pr.number));
        time = pr.updated_at;
      } else {
        const dep = body.deployment,
          status = body.deployment_status;
        if (
          !dep ||
          dep.production_environment !== false ||
          !/^preview\b/i.test(dep.environment) ||
          (status && status.state !== "success")
        )
          return;
        if (
          typeof dep.ref !== "string" ||
          /^[a-f0-9]{7,64}$/i.test(dep.ref) ||
          dep.ref.startsWith("refs/tags/")
        )
          return;
        branch = dep.ref.replace(/^refs\/heads\//, "");
        host = h.hostname;
        if (host.includes("{pr}")) {
          if (!status) return;
          const [prefix, suffix] = host.split("{pr}");
          const candidate = new URL(endpoint(status.environment_url)).hostname;
          const number = candidate.slice(
            prefix.length,
            candidate.length - suffix.length,
          );
          requireThat(/^[1-9]\d{0,14}$/.test(number), 400);
          host = prefix + number + suffix;
          const [existing] = await this.db.query(
            "select url from environments where workspace=$1 and branch=$2 and archived is null",
            [h.workspace, branch],
          );
          requireThat(
            existing?.url === "https://" + host + "/api/inngest",
            400,
          );
        }
        time = status?.created_at ?? dep.created_at;
        if (status)
          requireThat(
            endpoint(status.environment_url) === "https://" + host + "/",
            400,
          );
      }
      requireThat(!host.includes("{"), 400);
    }
    const stamp = new Date(time);
    requireThat(
      Number.isFinite(stamp.getTime()) &&
        Math.abs(Date.now() - stamp.getTime()) < 86400000,
      400,
    );
    const hash = await digest(sig);
    const saved = await this.db.transaction(async (q) => {
      await this.workspace(q, h.owner, h.workspace);
      requireThat(
        (await q("select id from preview_hooks where id=$1 for update", [id]))
          .length,
        404,
      );
      if (
        !(
          await q(
            "insert into deployment_receipts values($1,$2) on conflict do nothing returning hook",
            [id, hash],
          )
        ).length
      )
        return;
      return this.save(
        q,
        h.owner,
        {
          ...config,
          vercel,
          provisional: !vercel && (!!pr || !body.deployment_status),
          id: h.workspace,
          kind: "preview",
          branch,
          url: "https://" + host + "/api/inngest",
        },
        id,
        stamp,
      );
    });
    if (saved?.cell) await this.sync(saved.cell);
  }
  async sync(cell: string) {
    const [r] = await this.db.query(
      `update environments v set retry_at=now()+interval '1 minute' from cell_placement p join epochs e using(tenant,epoch)
 where v.cell=$1 and p.tenant=v.cell and v.archived is null and v.retry_at<=now() and (v.expires is null or v.expires>now()) returning v.url,v.revision,e.host,p.epoch,v.vercel_hook`,
      [cell],
    );
    if (!r || this.service.simulate) return;
    const origin = this.service.hosts[r.host];
    requireThat(new URL(origin).protocol === "https:", 503);
    const res = await this.send(origin + "/sync/" + cell, {
      method: "POST",
      headers: {
        authorization:
          "Bearer " + this.service.derive("admin:" + r.epoch + ":" + cell),
        "X-Vein-Cell-Epoch": String(r.epoch),
        "X-Vein-Revision": r.revision,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: r.url }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (res?.status === 425)
      await this.db.query(
        "update environments set retry_at=now()+interval '3 seconds' where cell=$1 and revision=$2",
        [cell, r.revision],
      );
    if (res?.ok) {
      if (r.vercel_hook)
        await this.db.query(
          "insert into verified_deployments select cell,vercel_hook,$3 from environments where cell=$1 and vercel_hook=$2 and archived is null on conflict do nothing",
          [cell, r.vercel_hook, r.url],
        );
      await this.db.query(
        "update environments set retry_at=case when provisional then now()+interval '5 minutes' end where cell=$1 and revision=$2",
        [cell, r.revision],
      );
    }
  }
  async assignments(host: string): Promise<Record<string, any>[]> {
    const rows = await this.db.query(
      `select p.tenant,p.epoch,p.desired_version,coalesce(pl.tier='free',false) hobby,
 coalesce(pl.tier in ('pro','enterprise') and (pl.paid_until<=now() or exists(select 1 from invoice_adjustments where invoice=pl.paid_invoice and (refunded or disputed))),false) suspended,
 r.staged_digest,t.credential_version,v.url,v.sealed_headers,v.concurrency,v.per_minute,v.archived,v.revision,
 (select json_agg(d.url) from verified_deployments d where d.cell=v.cell and d.hook=v.vercel_hook) verified
 from cell_placement p join tenants t on t.id=p.tenant join epochs e using(tenant,epoch)
 left join plans pl on pl.owner=t.owner
 left join environments v on v.cell=p.tenant
 left join recovery r on r.tenant=p.tenant and r.epoch=p.epoch-1
 where e.host=$1 and not exists(select 1 from recovery old where old.tenant=p.tenant and old.epoch=p.epoch)`,
      [host],
    );
    return rows.map(({ sealed_headers, ...r }) => ({
      ...r,
      headers: sealed_headers ? this.open(r.tenant, sealed_headers) : {},
    }));
  }
  private async archive(q: Query, cell: string) {
    await q(
      "update environments set archived=now(),sealed_headers=null,retry_at=null where cell=$1",
      [cell],
    );
    const [t] = await q(
      "update tenants set credential_version=credential_version+1 where id=$1 returning credential_version",
      [cell],
    );
    await q(
      "update api_keys set revoked_at=now() where tenant=$1 and revoked_at is null",
      [cell],
    );
    await q("delete from verified_deployments where cell=$1", [cell]);
    await q("delete from webhook_sources where cell=$1", [cell]);
    await this.invalidate?.(cell, t.credential_version);
  }
  async tick() {
    const stale = await this.db.query(
      "select cell from environments join tenants on id=cell where archived is null and (expires<=now() or reservation='released') limit 50",
    );
    for (const { cell } of stale)
      await this.db.transaction(async (q) => {
        const [r] = await q(
          "select cell from environments join tenants on id=cell where cell=$1 and archived is null and (expires<=now() or reservation='released') for update",
          [cell],
        );
        if (r) await this.archive(q, cell);
      });
    const retired = await this.db.query(
      "select cell from environments join cell_placement on tenant=cell where archived is not null",
    );
    this.draining = new Set(retired.map((r) => r.cell));
    for (const { cell } of retired)
      await this.db.transaction(async (q) => {
        const [placement] = await q(
          "select epoch from cell_placement where tenant=$1 for update",
          [cell],
        );
        if (!placement) return;
        try {
          await this.service.quorum?.seal(cell, placement.epoch);
        } catch {
          return;
        } // Live votes must expire first.
        await q("delete from cell_placement where tenant=$1", [cell]);
      });
    const rows = await this.db.query(
      "select cell from environments where retry_at<=now() order by retry_at limit 10",
    );
    await Promise.all(rows.map((r) => this.sync(r.cell)));
  }
}
export function decode(raw: Uint8Array) {
  try {
    const b = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch {}
  throw new Response(null, { status: 400 });
}
