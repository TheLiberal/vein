import ipaddr from "ipaddr.js";
import {
  createHmac,
  randomBytes,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { DB, Query } from "./db";
import { digest } from "../route";
import { isId, requireThat, uuid } from "./service";
import { audit } from "./audit";

export const secret = () => randomBytes(32).toString("base64url");
export function email(input: unknown) {
  requireThat(
    typeof input === "string" &&
      input.length <= 254 &&
      /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(input),
    400,
  );
  return input.toLowerCase();
}
type Provider = { id: string; secret: string };
type Config = {
  origin: string;
  github?: Provider;
  google?: Provider;
  send?: (to: string, kind: "invite" | "magic", token: string) => Promise<void>;
};
export function config(env: NodeJS.ProcessEnv): Config {
  const provider = (name: string) => {
    const id = env[name + "_CLIENT_ID"],
      secret = env[name + "_CLIENT_SECRET"];
    return id && secret ? { id, secret } : undefined;
  };
  const url = env.AUTH_MAIL_URL,
    token = env.AUTH_MAIL_TOKEN;
  const origin = "https://app.vein.run";
  return {
    origin,
    github: provider("GITHUB"),
    google: provider("GOOGLE"),
    send:
      url && token
        ? async (to, kind, code) => {
            requireThat(
              new URL(url).protocol === "https:" && token.length >= 32,
              503,
            );
            const res = await fetch(url, {
              method: "POST",
              headers: {
                authorization: "Bearer " + token,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                to,
                kind,
                link: origin + "/auth/" + kind + "#" + code,
              }),
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            });
            requireThat(res.ok, 503);
          }
        : undefined,
  };
}

const providers = {
  github: [
    "https://github.com/login/oauth/authorize",
    "https://github.com/login/oauth/access_token",
    "user:email",
  ],
  google: [
    "https://accounts.google.com/o/oauth2/v2/auth",
    "https://oauth2.googleapis.com/token",
    "openid email",
  ],
};
async function providerRequest(url: string, init: RequestInit) {
  const r = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  requireThat(r.ok, 401);
  return (await r.json()) as any;
}

export async function quota(q: Query, bucket: string, max: number) {
  const rows = await q(
    `insert into auth_limits values($1,1,now()+interval '10 minutes')
 on conflict(bucket) do update set
 hits=case when auth_limits.expires_at<=now() then 1 else auth_limits.hits+1 end,
 expires_at=case when auth_limits.expires_at<=now() then excluded.expires_at else auth_limits.expires_at end
 where auth_limits.hits<$2 or auth_limits.expires_at<=now() returning hits`,
    [await digest(bucket), max],
  );
  requireThat(rows.length, 429);
}
export async function sourceQuota(
  q: Query,
  purpose: "auth" | "invite",
  ip = "unknown",
) {
  const address = ipaddr.isValid(ip) ? ipaddr.process(ip) : null;
  if (address?.kind() === "ipv6") {
    const bytes = address.toByteArray();
    await quota(q, purpose + ":v6/64:" + bytes.slice(0, 8).join("."), 40);
    await quota(q, purpose + ":v6/48:" + bytes.slice(0, 6).join("."), 400);
  } else
    await quota(q, purpose + ":ip:" + (address?.toString() ?? "unknown"), 40);
}
export async function cleanup(q: Query) {
  for (const table of ["auth_limits", "challenges", "sessions", "invitations"])
    await q(
      `delete from ${table} where ctid in (select ctid from ${table} where expires_at<now() limit 5000)`,
    );
}
export class Auth {
  constructor(
    readonly db: DB,
    private signing: string,
    readonly cfg: Config,
    private request = providerRequest,
  ) {
    requireThat(signing.length >= 32, 500);
  }
  private sign(id: string) {
    return (
      "vs." +
      id +
      "." +
      createHmac("sha256", this.signing).update(id).digest("base64url")
    );
  }
  async session(token: string, q = this.db.query) {
    const id = token.split(".")[1];
    requireThat(
      isId(id) &&
        timingSafeEqual(
          Buffer.from(await digest(token)),
          Buffer.from(await digest(this.sign(id))),
        ),
      401,
    );
    const [user] = await q(
      "select u.*,s.id as session from sessions s join users u on u.id=s.member where s.id=$1 and expires_at>clock_timestamp()",
      [id],
    );
    requireThat(user, 401);
    return user;
  }
  private async login(
    q: Query,
    address: string,
    method: string,
    identity?: { subject: string; link?: string; authoritative: boolean },
  ) {
    const mail = email(address);
    await q("select pg_advisory_xact_lock(hashtext($1))", [mail]);
    let [user] = await q("select * from users where email=$1", [mail]);
    if (identity) {
      const [linked] = await q(
        "select member from oauth_identities where provider=$1 and subject=$2",
        [method, identity.subject],
      );
      if (linked) requireThat(user?.id === linked.member, 403);
      else {
        if (user)
          requireThat(
            identity.link &&
              (
                await q(
                  "select 1 from sessions where id=$1 and member=$2 and expires_at>clock_timestamp()",
                  [identity.link, user.id],
                )
              ).length,
            403,
          );
        else requireThat(identity.authoritative && !identity.link, 403);
      }
    }
    if (!user) {
      const home = uuid(),
        id = uuid();
      await q("insert into accounts(id) values($1)", [home]);
      await q("update orgs set approved=false where id=$1", [home]);
      await q("insert into users values($1,$2,$3)", [id, mail, home]);
      await q("insert into memberships values($1,$2,'owner')", [home, id]);
      await audit(q, home, id, "signup", mail);
      user = { id, home };
    }
    if (identity) {
      const inserted = await q(
        "insert into oauth_identities values($1,$2,$3) on conflict(provider,subject) do nothing returning member",
        [method, identity.subject, user.id],
      );
      if (inserted.length)
        await audit(q, user.home, user.id, "oauth.link", method);
      else
        requireThat(
          (
            await q(
              "select 1 from oauth_identities where provider=$1 and subject=$2 and member=$3",
              [method, identity.subject, user.id],
            )
          ).length,
          403,
        );
    }
    const id = uuid();
    await q("insert into sessions(id,member) values($1,$2)", [id, user.id]);
    await audit(q, user.home, user.id, "login", method);
    return Response.json({
      token: this.sign(id),
      org: user.home,
      user: user.id,
    });
  }
  private async magic(address: string) {
    requireThat(this.cfg.send, 503);
    await this.db.transaction(async (q) => {
      await quota(q, "mail:" + address, 3);
      await quota(q, "magic-mail", 1000);
    });
    await this.cfg.send(
      address,
      "magic",
      await this.challenge("magic", address),
    );
  }
  private async challenge(kind: string, binding: string, value = secret()) {
    await this.db.query(
      "insert into challenges(digest,kind,binding) values($1,$2,$3)",
      [await digest(value), kind, binding],
    );
    return value;
  }
  private async consume(kind: string, value: string) {
    requireThat(typeof value === "string" && value.length >= 32, 401);
    const [r] = await this.db.query(
      "delete from challenges where digest=$1 and kind=$2 and expires_at>clock_timestamp() returning binding",
      [await digest(value), kind],
    );
    requireThat(r, 401);
    return r.binding as string;
  }
  async handle(
    path: string,
    b: Record<string, any>,
    token: string,
    ip = "unknown",
  ) {
    if (
      [
        "/auth/magic",
        "/auth/google/start",
        "/auth/github/start",
        "/auth/passkey/assert/start",
        "/auth/passkey/register/start",
      ].includes(path)
    ) {
      await this.db.transaction(async (q) => {
        await sourceQuota(q, "auth", ip);
        await quota(q, "starts:" + path, 3000);
      });
    }
    const { origin } = this.cfg;
    if (path === "/auth/magic") {
      await this.magic(email(b.email));
      return Response.json({ sent: true });
    }
    if (path === "/auth/magic/verify") {
      const mail = await this.consume("magic", b.token);
      requireThat(email(b.email) === mail, 401);
      return this.db.transaction((q) => this.login(q, mail, "magic"));
    }
    if (path === "/auth/logout") {
      return this.db.transaction(async (q) => {
        const u = await this.session(token, q);
        await q("delete from sessions where id=$1", [u.session]);
        await audit(q, u.home, u.id, "logout", u.session);
        return Response.json({});
      });
    }
    if (path === "/auth/orgs") {
      const u = await this.session(token);
      return Response.json(
        await this.db.query(
          "select org,role from memberships where member=$1",
          [u.id],
        ),
      );
    }
    const match = path.match(/^\/auth\/(google|github)\/(start|callback)$/);
    if (match) {
      const name = match[1] as keyof typeof providers;
      const provider = this.cfg[name];
      requireThat(provider, 503);
      const [authorize, exchange, scope] = providers[name];
      const redirect_uri = origin + "/auth/" + name + "/callback",
        client_id = provider.id;
      if (match[2] === "start") {
        const verifier = secret(),
          state = await this.challenge(
            name,
            JSON.stringify({
              proof: await digest(verifier),
              link: token ? (await this.session(token)).session : undefined,
            }),
          );
        const code_challenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        return Response.json({
          verifier,
          url:
            authorize +
            "?" +
            new URLSearchParams({
              client_id,
              redirect_uri,
              scope,
              state,
              response_type: "code",
              code_challenge,
              code_challenge_method: "S256",
            }),
        });
      }
      const binding = JSON.parse(await this.consume(name, b.state));
      requireThat(
        typeof b.verifier === "string" &&
          typeof b.code === "string" &&
          binding.proof === (await digest(b.verifier)),
        401,
      );
      const data = await this.request(exchange, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: new URLSearchParams({
          code: b.code,
          client_id,
          client_secret: provider.secret,
          redirect_uri,
          grant_type: "authorization_code",
          code_verifier: b.verifier,
        }),
      });
      requireThat(typeof data.access_token === "string", 401);
      const profile = await this.request(
        name === "google"
          ? "https://openidconnect.googleapis.com/v1/userinfo"
          : "https://api.github.com/user/emails",
        {
          headers: {
            Authorization: "Bearer " + data.access_token,
            "User-Agent": "Vein-Cloud",
          },
        },
      );
      const mail =
        name === "google"
          ? profile.email_verified === true && profile.email
          : profile.find((e: any) => e.primary === true && e.verified === true)
              ?.email;
      requireThat(mail, 401);
      const subject =
        name === "google"
          ? profile.sub
          : (
              await this.request("https://api.github.com/user", {
                headers: {
                  Authorization: "Bearer " + data.access_token,
                  "User-Agent": "Vein-Cloud",
                },
              })
            ).id;
      requireThat(
        name === "google"
          ? typeof subject === "string" && subject.length > 0
          : Number.isSafeInteger(subject),
        401,
      );
      // Third-party email verification may predate a mailbox reassignment.
      // Prove current access first, then link explicitly from a signed-in session.
      const authoritative =
        name === "google" &&
        (!!profile.hd || email(mail).endsWith("@gmail.com"));
      if (
        !authoritative &&
        !binding.link &&
        !(
          await this.db.query("select 1 from users where email=$1", [
            email(mail),
          ])
        ).length
      ) {
        await this.magic(email(mail));
        return Response.json({ verifyEmail: true });
      }
      return this.db.transaction((q) =>
        this.login(q, mail, name, {
          subject: String(subject),
          link: binding.link,
          authoritative,
        }),
      );
    }
    const passkey = path.match(
      /^\/auth\/passkey\/(register|assert)\/(start|finish)$/,
    );
    requireThat(passkey, 404);
    const kind = passkey[1],
      rpID = new URL(origin).hostname;
    const user = kind === "register" ? await this.session(token) : null;
    if (passkey[2] === "start") {
      const options = user
        ? await generateRegistrationOptions({
            rpID,
            rpName: "Vein",
            userName: user.email,
            userID: new TextEncoder().encode(user.id),
            authenticatorSelection: {
              residentKey: "required",
              userVerification: "required",
            },
          })
        : await generateAuthenticationOptions({
            rpID,
            userVerification: "required",
          });
      await this.challenge(kind, user?.session ?? "", options.challenge);
      return Response.json(options);
    }
    requireThat(
      (await this.consume(kind, b.challenge)) === (user?.session ?? ""),
      401,
    );
    const params = {
      response: b.response,
      expectedChallenge: b.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    };
    if (user) {
      const result = await verifyRegistrationResponse(params).catch(() => null);
      requireThat(result?.verified, 401);
      const { id, publicKey, counter } = result.registrationInfo.credential;
      return this.db.transaction(async (q) => {
        await this.session(token, q);
        await q("insert into passkeys values($1,$2,$3,$4)", [
          id,
          user.id,
          Buffer.from(publicKey).toString("base64url"),
          counter,
        ]);
        await audit(q, user.home, user.id, "passkey.register", id);
        return Response.json({});
      });
    }
    return this.db.transaction(async (q) => {
      requireThat(typeof b.response?.id === "string", 401);
      const [key] = await q(
        "select p.*,u.email from passkeys p join users u on u.id=p.member where p.id=$1 for update of p",
        [b.response.id],
      );
      requireThat(key, 401);
      const result = await verifyAuthenticationResponse({
        ...params,
        credential: {
          id: key.id,
          publicKey: new Uint8Array(Buffer.from(key.public_key, "base64url")),
          counter: Number(key.counter),
        },
      }).catch(() => null);
      requireThat(result?.verified, 401);
      await q("update passkeys set counter=$2 where id=$1", [
        key.id,
        result.authenticationInfo.newCounter,
      ]);
      return this.login(q, key.email, "passkey");
    });
  }
}
