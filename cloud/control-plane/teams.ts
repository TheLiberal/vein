import { X509Certificate } from "node:crypto";
import ipaddr from "ipaddr.js";
import { Auth, email, secret, quota, sourceQuota } from "./auth";
import { audit, exportAudit } from "./audit";
import { digest } from "../route";
import { requireThat, isId, uuid } from "./service";
import type { Query } from "./db";

const routes = {
  owner: [
    "/plans",
    "/subscribe",
    "/portal",
    "/replica",
    "/alerts",
    "/inspect",
    "/replay",
    "/environments",
    "/sources",
    "/signing-key",
    "/sync",
    "/team/role",
    "/team/remove",
    "/team/invitations",
    "/team/cancel",
    "/team/ips",
    "/team/saml",
    "/keys/issue",
    "/keys/revoke",
    "/manage/owner",
  ],
  admin: [
    "/checkout",
    "/provision",
    "/team/invite",
    "/team/members",
    "/keys/list",
    "/audit",
    "/audit.csv",
    "/team/metadata",
    "/console/manage",
  ],
  developer: ["/issue", "/revoke", "/console/operate", "/manage/write"],
  readonly: ["/overview", "/metrics", "/otlp", "/console/read", "/manage/read"],
};
const roles = Object.keys(routes);
const scopes: Record<string, string[]> = {
  read: ["/manage/read"],
  write: ["/manage/read", "/manage/write"],
  readonly: ["/overview", "/metrics", "/otlp", "/manage/read"],
  mcp: ["/overview", "/mcp/tenants", "/manage/read"],
  ingest: ["/ingest"],
  admin: [
    "/overview",
    "/metrics",
    "/otlp",
    "/issue",
    "/revoke",
    "/provision",
    "/audit",
    "/audit.csv",
    "/manage/read",
    "/manage/write",
  ],
};
export function allowed(path: string, role: string, scope?: string) {
  if (scope)
    return Object.hasOwn(scopes, scope) && scopes[scope].includes(path);
  const level = roles.indexOf(role);
  return (
    level >= 0 &&
    Object.values(routes)
      .slice(level)
      .some((paths) => paths.includes(path))
  );
}
async function checkIP(q: Query, org: string, ip?: string) {
  const address =
    ip && ipaddr.isValid(ip) ? ipaddr.process(ip).toString() : null;
  const [row] = await q(
    "select count(*)=0 or coalesce(bool_or($2::inet <<= network),false) ok from ip_allowlists where org=$1",
    [org, address],
  );
  requireThat(row.ok, 403);
}
type Body = Record<string, any>;
export class Teams {
  constructor(
    readonly auth: Auth,
    readonly bootstrap: Map<string, string>,
  ) {}
  async authorize(
    q: Query,
    path: string,
    token: string,
    requested?: string,
    ip?: string,
    tenant?: string,
  ) {
    requireThat(requested === undefined || typeof requested === "string", 400);
    const hash = await digest(token);
    let org = this.bootstrap.get(hash),
      actor = "bootstrap",
      role = "owner",
      scope: string | undefined;
    if (!org && token.startsWith("vs.")) {
      const u = await this.auth.session(token, q);
      org = requested ?? u.home;
      const [membership] = await q(
        "select role from memberships where org=$1 and member=$2 for share",
        [org, u.id],
      );
      requireThat(membership, 403);
      role = membership.role;
      actor = u.id;
    } else if (!org) {
      const [key] = await q(
        "select id,org,scope,scoped_tenant from api_keys where digest=$1 and org is not null and revoked_at is null and (expires_at is null or expires_at>clock_timestamp())",
        [hash],
      );
      requireThat(key, 401);
      if (key.scope === "read" || key.scope === "write")
        requireThat(tenant && isId(tenant) && key.scoped_tenant === tenant, 403);
      org = key.org;
      scope = key.scope;
      actor = "key:" + key.id;
    }
    requireThat(
      org &&
        (requested === undefined || requested === org) &&
        allowed(path, role, scope),
      403,
    );
    await checkIP(q, org, ip);
    if (
      ["/checkout", "/provision", "/subscribe", "/portal", "/plans"].includes(
        path,
      )
    )
      requireThat(
        (await q("select 1 from orgs where id=$1 and approved", [org])).length,
        403,
      );
    return { org, actor, role };
  }
  async handle(path: string, b: Body, token: string, ip?: string) {
    const { db, cfg } = this.auth;
    if (path === "/team/accept")
      return db.transaction(async (q) => {
        const u = await this.auth.session(token, q);
        requireThat(typeof b.token === "string", 400);
        const [invite] = await q(
          "delete from invitations where digest=$1 and email=$2 and expires_at>clock_timestamp() returning org,role",
          [await digest(b.token), u.email],
        );
        requireThat(invite, 403);
        await checkIP(q, invite.org, ip);
        await q("insert into memberships values($1,$2,$3)", [
          invite.org,
          u.id,
          invite.role,
        ]);
        await audit(q, invite.org, u.id, "invite.accept", invite.role);
        return Response.json({ org: invite.org });
      });
    const code = secret();
    const response = await db.transaction(async (q) => {
      const { org, actor, role } = await this.authorize(
        q,
        path,
        token,
        b.org,
        ip,
      );
      if (
        ![
          "/team/members",
          "/team/invitations",
          "/keys/list",
          "/team/metadata",
          "/mcp/tenants",
          "/keys/revoke",
          "/team/remove",
          "/team/cancel",
        ].includes(path)
      )
        await quota(q, "manage:" + org, 120);
      const record = (action: string, subject: string) =>
        audit(q, org, actor, action, subject);
      switch (path) {
        case "/team/members":
          return Response.json(
            await q(
              "select u.id,u.email,m.role from memberships m join users u on u.id=m.member where org=$1",
              [org],
            ),
          );
        case "/team/invitations":
          return Response.json(
            await q(
              "select email,role,inviter,expires_at from invitations where org=$1",
              [org],
            ),
          );
        case "/team/cancel": {
          const address = email(b.email);
          requireThat(
            (
              await q(
                "delete from invitations where org=$1 and email=$2 returning email",
                [org, address],
              )
            ).length,
            404,
          );
          await record("invite.cancel", address);
          break;
        }
        case "/team/invite": {
          requireThat(cfg.send, 503);
          const address = email(b.email);
          requireThat(
            roles.includes(b.role) &&
              (role === "owner" || ["developer", "readonly"].includes(b.role)),
            403,
          );
          await quota(q, "invite:" + address, 3);
          const inviter = actor === "bootstrap" ? "bootstrap:" + org : actor;
          await quota(q, "inviter:" + inviter, 30);
          await sourceQuota(q, "invite", ip);
          const [workspace] = await q("select approved from orgs where id=$1", [
            org,
          ]);
          if (!workspace.approved) await quota(q, "trial-invite:" + org, 5);
          await quota(q, "invite-mail", 1000);
          const updated = await q(
            `insert into invitations(digest,org,email,role,inviter) values($1,$2,$3,$4,$5)
             on conflict(org,email) do update set inviter=excluded.inviter,
               digest=excluded.digest,role=excluded.role,expires_at=excluded.expires_at
             where $6::boolean or invitations.expires_at <= now()
                or (invitations.inviter=excluded.inviter and invitations.role in ('developer','readonly'))
             returning email`,
            [await digest(code), org, address, b.role, actor, role === "owner"],
          );
          requireThat(updated.length, 403);
          await record("invite", address + " " + b.role);
          break;
        }
        case "/team/remove":
        case "/team/role": {
          requireThat(
            isId(b.member) &&
              (path === "/team/remove" || roles.includes(b.role)),
            400,
          );
          requireThat(actor !== b.member, 403);
          const [old] = await q(
            "select role from memberships where org=$1 and member=$2 for update",
            [org, b.member],
          );
          requireThat(old, 404);
          requireThat(
            old.role !== "owner" ||
              actor !== "bootstrap" ||
              (
                await q(
                  "select 1 from memberships where org=$1 and member<>$2 and role='owner' for update",
                  [org, b.member],
                )
              ).length,
            409,
          );
          await q(
            "delete from invitations where org=$1 and (inviter=$2 or email=(select email from users where id=$2::text::uuid))",
            [org, b.member],
          );
          const revoked = await q(
            "update api_keys set revoked_at=now() where org=$1 and issuer=$2 and revoked_at is null returning id",
            [org, b.member],
          );
          for (const key of revoked) await record("key.revoke", key.id);
          if (path === "/team/remove") {
            await q("delete from memberships where org=$1 and member=$2", [
              org,
              b.member,
            ]);
            await record("member.remove", b.member);
            break;
          }
          await q("update memberships set role=$3 where org=$1 and member=$2", [
            org,
            b.member,
            b.role,
          ]);
          await record(
            "role.change",
            b.member + " " + old.role + " -> " + b.role,
          );
          break;
        }
        case "/keys/issue": {
          requireThat(
            typeof b.scope === "string" && Object.hasOwn(scopes, b.scope),
            400,
          );
          requireThat(
            b.expiresAt === undefined ||
              (typeof b.expiresAt === "string" &&
                Date.parse(b.expiresAt) > Date.now()),
            400,
          );
          await quota(q, "issue:" + org, 20);
          const [count] = await q(
            "select count(*) n from api_keys where org=$1 and revoked_at is null and (expires_at is null or expires_at>now())",
            [org],
          );
          requireThat(Number(count.n) < 100, 409);
          const scoped = b.scope === "read" || b.scope === "write";
          if (scoped) {
            requireThat(isId(b.tenant), 400);
            requireThat((await q("select 1 from tenants where id=$1 and owner=$2 and reservation='captured'", [b.tenant, org])).length, 403);
          } else requireThat(b.tenant === undefined, 400);
          const key = scoped
            ? "vein_" + (b.scope === "read" ? "ro_" : "rw_") + b.tenant + "_" + code
            : "vk_" + b.scope + "_" + code,
            id = uuid(),
            prefix = key.slice(0, -35);
          await q(
            "insert into api_keys(id,org,digest,prefix,scope,expires_at,issuer,scoped_tenant) values($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              id,
              org,
              await digest(key),
              prefix,
              b.scope,
              b.expiresAt ? new Date(b.expiresAt).toISOString() : null,
              actor,
              scoped ? b.tenant : null,
            ],
          );
          await record("key.issue", id + " " + b.scope);
          return Response.json({ id, key, prefix });
        }
        case "/keys/list": {
          requireThat(b.after === undefined || isId(b.after), 400);
          const rows = await q(
            "select id,issuer,prefix,scope,scoped_tenant,expires_at,revoked_at from api_keys where org=$1 and ($2::uuid is null or id>$2) order by id limit 101",
            [org, b.after ?? null],
          );
          return Response.json({
            keys: rows.slice(0, 100),
            next: rows.length > 100 ? rows[99].id : null,
          });
        }
        case "/keys/revoke": {
          requireThat(isId(b.keyId), 400);
          requireThat(
            (
              await q(
                "update api_keys set revoked_at=clock_timestamp() where org=$1 and id=$2 and revoked_at is null returning id",
                [org, b.keyId],
              )
            ).length,
            404,
          );
          await record("key.revoke", b.keyId);
          break;
        }
        case "/team/ips": {
          requireThat(
            Array.isArray(b.networks) && b.networks.length <= 100,
            400,
          );
          await q("select id from orgs where id=$1 for update", [org]);
          await q("delete from ip_allowlists where org=$1", [org]);
          for (const network of b.networks) {
            requireThat(
              typeof network === "string" && ipaddr.isValidCIDR(network),
              400,
            );
            const [addr, len] = ipaddr.parseCIDR(network);
            await q("insert into ip_allowlists values($1,network($2::inet))", [
              org,
              addr.toString() + "/" + len,
            ]);
          }
          await checkIP(q, org, ip);
          await record("allowlist.edit", b.networks.join(","));
          break;
        }
        case "/team/saml": {
          requireThat(
            (await q("select id from orgs where id=$1 and enterprise", [org]))
              .length,
            403,
          );
          requireThat(
            [b.entityId, b.ssoUrl, b.certificate].every(
              (s) => typeof s === "string" && s.length && s.length <= 16384,
            ) &&
              URL.canParse(b.ssoUrl) &&
              new URL(b.ssoUrl).protocol === "https:",
            400,
          );
          let cert: X509Certificate;
          try {
            cert = new X509Certificate(b.certificate);
          } catch {
            throw new Response(null, { status: 400 });
          }
          await q(
            "insert into saml_config values($1,$2,$3,$4) on conflict(org) do update set entity_id=$2,sso_url=$3,certificate=$4",
            [org, b.entityId, b.ssoUrl, cert.toString()],
          );
          await record("saml.configure", b.entityId);
          break;
        }
        case "/team/metadata": {
          const [config] = await q(
            "select entity_id,sso_url,certificate from saml_config join orgs on orgs.id=org where org=$1 and enterprise",
            [org],
          );
          requireThat(config, 404);
          return Response.json(config);
        }
        case "/audit":
        case "/audit.csv":
          await record("audit.export", path);
          return exportAudit(q, org, b, path === "/audit.csv");
        case "/mcp/tenants":
          return Response.json(
            await q("select id,name from tenants where owner=$1", [org]),
          );
        default:
          throw new Response(null, { status: 404 });
      }
      return Response.json({});
    });
    if (path === "/team/invite")
      await cfg.send!(email(b.email), "invite", code);
    return response;
  }
}

// Only a configured, network-isolated ingress may supply the client header.
export function clientIP(req: Request, peer?: string, trusted?: string) {
  if (!peer || !ipaddr.isValid(peer)) return;
  const remote = ipaddr.process(peer);
  if (!trusted) return remote.toString();
  if (
    !trusted.split(",").some((cidr) => {
      const [network, bits] = ipaddr.parseCIDR(cidr.trim());
      return network.kind() === remote.kind() && remote.match(network, bits);
    })
  )
    return;
  const value = req.headers.get("Fly-Client-IP");
  return value && ipaddr.isValid(value)
    ? ipaddr.process(value).toString()
    : undefined;
}
