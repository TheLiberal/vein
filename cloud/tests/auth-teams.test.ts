import { test, expect, afterEach } from "bun:test";
import { Auth, secret, cleanup } from "../control-plane/auth";
import { Teams, allowed, clientIP } from "../control-plane/teams";
import { audit } from "../control-plane/audit";
import { local } from "../control-plane/db";
import { Service, uuid } from "../control-plane/service";
import { digest } from "../route";

const db = await local();
afterEach(async () => {
  await db.query("delete from auth_limits");
});
const outbox = new Map<string, string>();
const auth = new Auth(db, secret(), {
  origin: "https://app.vein.run",
  google: { id: "fake", secret: secret() },
  github: { id: "fake", secret: secret() },
  async send(address, kind, token) {
    outbox.set(kind + address, token);
  },
});
const bootstrap = secret();
await db.query("insert into accounts(id) values('legacy')");
const teams = new Teams(auth, new Map([[await digest(bootstrap), "legacy"]]));
async function body(r: Promise<Response>): Promise<any> {
  return (await r).json();
}
async function login(email: string) {
  await auth.handle("/auth/magic", { email }, "");
  return body(
    auth.handle(
      "/auth/magic/verify",
      { email, token: outbox.get("magic" + email) },
      "",
    ),
  );
}
function denied(request: Promise<unknown>, status = 403) {
  return expect(request).rejects.toMatchObject({ status });
}
const access = (path: string, token: string, org?: string, ip?: string) =>
  teams.authorize(db.query, path, token, org, ip);
test("single use magic, signed session, test capacity gate and logout", async () => {
  const email = "one@example.com",
    a = await login(email);
  await denied(
    auth.handle(
      "/auth/magic/verify",
      { email, token: outbox.get("magic" + email) },
      "",
    ),
    401,
  );
  expect((await login(email)).user).toBe(a.user);
  await denied(access("/overview", a.token + "x"), 401);
  await denied(access("/provision", a.token));
  await denied(access("/checkout", a.token));
  expect((await access("/provision", bootstrap)).org).toBe("legacy");
  await auth.handle("/auth/logout", {}, a.token);
  await denied(access("/overview", a.token), 401);
});
test("email-bound invitation, live RBAC, demotion invalidates invites and keys, removal", async () => {
  const a = await login("a@example.com"),
    email = "b@example.com",
    b = await login(email);
  const { org } = a;
  await denied(access("/overview", b.token, org));
  const invite = (role: string) =>
    teams.handle("/team/invite", { email, role }, a.token);
  await invite("readonly");
  const code = { token: outbox.get("invite" + email) };
  await denied(teams.handle("/team/accept", code, a.token));
  await teams.handle("/team/accept", code, b.token);
  await denied(teams.handle("/team/accept", code, b.token));
  expect((await access("/overview", b.token, org)).role).toBe("readonly");
  await denied(access("/issue", b.token, org));
  const set = (role: string) =>
    teams.handle("/team/role", { member: b.user, role }, a.token);
  await set("developer");
  await access("/issue", b.token, org);
  await denied(access("/sync", b.token, org));
  await set("admin");
  await denied(
    teams.handle("/team/invite", { org, email, role: "owner" }, b.token),
  );
  await set("owner");
  const alt = "alt@example.com";
  await teams.handle(
    "/team/invite",
    { org, email: alt, role: "owner" },
    b.token,
  );
  const { key } = await body(
    teams.handle("/keys/issue", { org, scope: "admin" }, b.token),
  );
  await set("readonly");
  await denied(access("/overview", key), 401);
  await denied(
    teams.handle(
      "/team/accept",
      { token: outbox.get("invite" + alt) },
      (await login(alt)).token,
    ),
  );
  await teams.handle("/team/remove", { member: b.user }, a.token);
  await denied(access("/overview", b.token, org));
  await denied(teams.handle("/team/remove", { member: a.user }, a.token));
  await invite("developer");
  await teams.handle("/team/cancel", { email }, a.token);
  await denied(
    teams.handle(
      "/team/accept",
      { token: outbox.get("invite" + email) },
      b.token,
    ),
  );
});
test("scoped key secrets never listed, tenant isolation, expiry, revocation", async () => {
  const { token, org } = await login("keys@example.com");
  for (const [scope, path] of Object.entries({
    readonly: "/overview",
    mcp: "/mcp/tenants",
    ingest: "/ingest",
    admin: "/issue",
  })) {
    const { key, prefix, id } = await body(
      teams.handle("/keys/issue", { scope }, token),
    );
    expect(key.startsWith(prefix)).toBeTrue();
    const list = await (await teams.handle("/keys/list", {}, token)).text();
    expect(list).toContain(prefix);
    expect(list).not.toContain(key);
    await access(path, key, org);
    await denied(access(path, key, "legacy"));
    await denied(access("/keys/issue", key));
    await denied(access("/signing-key", key));
    await denied(teams.handle("/keys/revoke", { keyId: id }, bootstrap), 404);
    if (scope === "readonly")
      await db.query("update api_keys set expires_at=now() where id=$1", [id]);
    else await teams.handle("/keys/revoke", { keyId: id }, token);
    await denied(access(path, key), 401);
  }
  expect(allowed("/promote", "owner")).toBeFalse();
  expect(allowed("/overview", "owner", "ingest")).toBeFalse();
});
test("IP policy applies to bootstrap and scoped keys and rolls back lockout", async () => {
  const ip = "203.0.113.3";
  const { key } = await body(
    teams.handle("/keys/issue", { scope: "readonly" }, bootstrap),
  );
  const set = (networks: string[]) =>
    teams.handle("/team/ips", { networks }, bootstrap, ip);
  await set(["203.0.113.0/24", "2001:db8::/32"]);
  await denied(set(["10.0.0.0/8"]));
  for (const token of [bootstrap, key]) {
    await denied(access("/overview", token));
    await denied(access("/overview", token, undefined, "10.0.0.1"));
    await access("/overview", token, undefined, "::ffff:" + ip);
    await access("/overview", token, undefined, "2001:db8::1");
  }
  const req = new Request("https://example.com", {
    headers: { "Fly-Client-IP": ip },
  });
  expect(clientIP(req, "10.0.0.2", "10.0.0.0/24")).toBe(ip);
  expect(clientIP(req, "10.0.1.2", "10.0.0.0/24")).toBeUndefined();
  expect(clientIP(req, "10.0.1.2")).toBe("10.0.1.2");
  await set([]);
});
test("audit pagination, tenant provision, actor attribution, CSV quoting and isolation", async () => {
  const a = await login("audit@example.com");
  const service = new Service(
    db,
    secret(),
    secret(),
    { iad: "https://example.invalid" },
    4,
    true,
  );
  await service.credit(a.org, 2900, uuid());
  const { tenant } = await service.provision(a.org, "demo", uuid(), a.user);
  await audit(db.query, a.org, a.user, "test", '=X,"hey"');
  const page = await body(teams.handle("/audit", { limit: 2 }, a.token));
  expect(page.rows).toHaveLength(2);
  const next = await body(
    teams.handle("/audit", { before: page.next }, a.token),
  );
  expect(next.rows[0]).toMatchObject({
    actor: a.user,
    action: "provision",
    subject: tenant,
  });
  const csv = await (await teams.handle("/audit.csv", {}, a.token)).text();
  expect(csv).toContain(`"'=X,""hey"""`);
  expect(csv).not.toContain("one@example.com");
  await denied(teams.handle("/audit", { limit: 501 }, a.token), 400);
});
test("provider state is bound to the browser and passkey registration requires the initiating session", async () => {
  for (const provider of ["github", "google"]) {
    const path = "/auth/" + provider;
    const start = await body(auth.handle(path + "/start", {}, ""));
    const state = new URL(start.url).searchParams.get("state");
    await denied(
      auth.handle(
        path + "/callback",
        { state, code: "invalid", verifier: "wrong" },
        "",
      ),
      401,
    );
  }
  const a = await login("pass@example.com");
  const path = "/auth/passkey/register/";
  await denied(auth.handle(path + "start", {}, ""), 401);
  const options = await body(auth.handle(path + "start", {}, a.token));
  expect(options.rp.id).toBe("app.vein.run");
  await denied(
    auth.handle(
      path + "finish",
      { challenge: options.challenge },
      (await login("other@example.com")).token,
    ),
    401,
  );
  const assertion = await body(
    auth.handle("/auth/passkey/assert/start", {}, ""),
  );
  await denied(
    auth.handle(
      "/auth/passkey/assert/finish",
      { challenge: assertion.challenge, response: { id: "missing" } },
      "",
    ),
    401,
  );
});
test("mail quotas and expired challenge cleanup", async () => {
  const start = () =>
    auth.handle("/auth/magic", { email: "quota@example.com" }, "");
  for (let i = 0; i < 3; i++) await start();
  await denied(start(), 429);
  await db.query("update challenges set expires_at=now()-interval '1 minute'");
  await cleanup(db.query);
  expect(await db.query("select * from challenges")).toHaveLength(0);
});

test("OAuth callbacks require verified mail and stable subjects, with explicit account linking", async () => {
  let sub = "google-id",
    verified = true,
    address = "google@gmail.com";
  const oauth = new Auth(db, secret(), auth.cfg, async (url) => {
    if (url.endsWith("token")) return { access_token: "test" };
    if (url.endsWith("/user")) return { id: 123 };
    if (url.endsWith("/emails"))
      return [{ primary: true, verified, email: address }];
    return { sub, email: address, email_verified: verified };
  });
  async function callback(name: string, token = "") {
    const path = "/auth/" + name;
    const start = await body(oauth.handle(path + "/start", {}, token, "oauth"));
    return body(
      oauth.handle(
        path + "/callback",
        {
          state: new URL(start.url).searchParams.get("state"),
          verifier: start.verifier,
          code: "code",
        },
        "",
      ),
    );
  }
  const user = await callback("google");
  expect((await callback("google")).user).toBe(user.user);
  sub = "substitute";
  await denied(callback("google"));
  await denied(callback("github"));
  expect((await callback("github", user.token)).user).toBe(user.user);
  expect((await callback("github")).user).toBe(user.user);
  address = "non-authoritative@example.com";
  expect(await callback("google")).toEqual({ verifyEmail: true });
  expect(await callback("github")).toEqual({ verifyEmail: true });
  expect(
    await db.query("select id from users where email=$1", [address]),
  ).toHaveLength(0);
  verified = false;
  await denied(callback("github"), 401);
});
test("enterprise SAML configuration is gated and scoped", async () => {
  const { token, org } = await login("saml@example.com");
  const { rootCertificates } = await import("node:tls");
  const data = {
    entityId: "urn:example",
    ssoUrl: "https://example.com/sso",
    certificate: rootCertificates[0],
  };
  await denied(teams.handle("/team/saml", data, token));
  await db.query("update orgs set enterprise=true where id=$1", [org]);
  await teams.handle("/team/saml", data, token);
  expect(
    (await body(teams.handle("/team/metadata", {}, token))).entity_id,
  ).toBe(data.entityId);
  await denied(teams.handle("/team/metadata", {}, bootstrap), 404);
});

test("IPv6 rotation shares a quota without starving unrelated clients", async () => {
  const start = (ip: string) =>
    auth.handle("/auth/passkey/assert/start", {}, "", ip);
  for (let i = 1; i <= 40; i++) await start("2001:db8:1::" + i);
  await denied(start("2001:db8:1::abcd"), 429);
  await start("203.0.113.1");
  await db.query("update auth_limits set hits=3000 where bucket=$1", [
    await digest("starts:/auth/passkey/assert/start"),
  ]);
  await denied(start("203.0.113.2"), 429);
  await auth.handle("/auth/github/start", {}, "", "203.0.113.2");
});
test("key churn is bounded and revocation remains available", async () => {
  const { token } = await login("limits@example.com");
  const issue = () =>
    body(teams.handle("/keys/issue", { scope: "readonly" }, token));
  const first = await issue();
  for (let n = 1; n < 20; n++) await issue();
  await denied(issue(), 429);
  await teams.handle("/keys/revoke", { keyId: first.id }, token);
  const { keys } = await body(teams.handle("/keys/list", {}, token));
  const page = await body(
    teams.handle("/keys/list", { after: keys[9].id }, token),
  );
  expect(page.keys).toEqual(keys.slice(10));
});

test("invitation floods across accounts cannot consume sign-in mail", async () => {
  const ip = "192.0.2.42";
  for (let i = 0; i < 9; i++) {
    const { token } = await login("trial" + i + "@example.com");
    const invite = (n: number) =>
      teams.handle(
        "/team/invite",
        { email: "invite" + i + "-" + n + "@example.com", role: "readonly" },
        token,
        ip,
      );
    if (i === 8) await denied(invite(0), 429);
    else {
      for (let j = 0; j < 5; j++) await invite(j);
      await denied(invite(5), 429);
    }
  }
  await db.query("update auth_limits set hits=1000 where bucket=$1", [
    await digest("invite-mail"),
  ]);
  await auth.handle(
    "/auth/magic",
    { email: "unrelated@example.com" },
    "",
    "192.0.2.43",
  );
  expect(outbox.has("magicunrelated@example.com")).toBeTrue();
});

test("discoverable passkey registration and signed assertion issue a session exactly once", async () => {
  const { generateKeyPairSync, sign, createHash, randomBytes } =
    await import("node:crypto");
  const { isoCBOR } = await import("@simplewebauthn/server/helpers");
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(x!, "base64url"))],
      [-3, new Uint8Array(Buffer.from(y!, "base64url"))],
    ]),
  );
  const user = await login("webauthn@example.com");
  const rpHash = createHash("sha256").update("app.vein.run").digest();
  const raw = randomBytes(32),
    id = raw.toString("base64url");
  const credential = {
    type: "public-key",
    id,
    rawId: id,
    clientExtensionResults: {},
  };
  const client = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin: auth.cfg.origin }));
  const register = "/auth/passkey/register/",
    assert = "/auth/passkey/assert/";
  const options = await body(auth.handle(register + "start", {}, user.token));
  // UP, UV and attested credential data, zero counter and AAGUID, 32-byte ID.
  const registration = Buffer.concat([
    rpHash,
    Buffer.from([0x45]),
    Buffer.alloc(20),
    Buffer.from([0, 32]),
    raw,
    cose,
  ]);
  const attestationObject = Buffer.from(
    isoCBOR.encode(
      new Map<string, any>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(registration)],
      ]),
    ),
  ).toString("base64url");
  await auth.handle(
    register + "finish",
    {
      challenge: options.challenge,
      response: {
        ...credential,
        response: {
          clientDataJSON: client("webauthn.create", options.challenge).toString(
            "base64url",
          ),
          attestationObject,
        },
      },
    },
    user.token,
  );
  const { challenge } = await body(auth.handle(assert + "start", {}, ""));
  const data = client("webauthn.get", challenge);
  const flags = Buffer.concat([rpHash, Buffer.from([5, 0, 0, 0, 1])]);
  const signature = sign(
    "sha256",
    Buffer.concat([flags, createHash("sha256").update(data).digest()]),
    privateKey,
  );
  const finish = () =>
    body(
      auth.handle(
        assert + "finish",
        {
          challenge,
          response: {
            ...credential,
            response: {
              authenticatorData: flags.toString("base64url"),
              clientDataJSON: data.toString("base64url"),
              signature: signature.toString("base64url"),
            },
          },
        },
        "",
      ),
    );
  expect((await auth.session((await finish()).token)).id).toBe(user.user);
  await denied(finish(), 401);
});

test("bootstrap invitation limits are independent across organizations", async () => {
  const other = secret();
  await db.query("insert into accounts(id) values('second-legacy')");
  const legacy = new Teams(
    auth,
    new Map([
      [await digest(bootstrap), "legacy"],
      [await digest(other), "second-legacy"],
    ]),
  );
  const invite = (index: number, token = bootstrap, ip = "192.0.2.111") =>
    legacy.handle(
      "/team/invite",
      { email: "legacy" + index + "@example.com", role: "owner" },
      token,
      ip,
    );
  for (let n = 0; n < 30; n++) await invite(n);
  await denied(invite(30), 429);
  await invite(31, other, "192.0.2.112");
});

test("admins cannot replace an owner's pending invitations", async () => {
  const { token, org } = await login("invite-owner@example.com");
  const adminEmail = "invite-admin@example.com";
  const admin = await login(adminEmail);
  await teams.handle(
    "/team/invite",
    { email: adminEmail, role: "admin" },
    token,
  );
  await teams.handle(
    "/team/accept",
    { token: outbox.get("invite" + adminEmail) },
    admin.token,
  );
  for (const role of ["owner", "admin", "developer"]) {
    const email = "pending-" + role + "@example.com";
    await teams.handle("/team/invite", { email, role }, token);
    const original = outbox.get("invite" + email);
    await denied(
      teams.handle(
        "/team/invite",
        { org, email, role: "readonly" },
        admin.token,
      ),
    );
    expect(outbox.get("invite" + email)).toBe(original);
    const recipient = await login(email);
    await teams.handle("/team/accept", { token: original }, recipient.token);
    expect((await access("/overview", recipient.token, org)).role).toBe(role);
  }
});

test("tenant keys are bound to one cell and role even within an organization", async () => {
  const tenant = uuid(), other = uuid();
  for (const id of [tenant, other])
    await db.query("insert into tenants(id,owner,name,operation,reservation) values($1,'legacy',$2,$3,'captured')", [id, id, uuid()]);
  for (const scope of ["read", "write"]) {
    const {key,id} = await body(teams.handle("/keys/issue", {scope, tenant}, bootstrap));
    expect(key.startsWith((scope === "read" ? "vein_ro_" : "vein_rw_") + tenant + "_")).toBeTrue();
    const check = (role: string, cell = tenant) => teams.authorize(db.query, "/manage/" + role,key,undefined,undefined,cell);
    await check("read");
    if (scope === "read") await denied(check("write"));
    else await check("write");
    await denied(check("owner"));
    await denied(check("read",other));
    await denied(access("/manage/read",key));
    await denied(access("/overview",key));
    await teams.handle("/keys/revoke",{keyId:id},bootstrap);
    await denied(check("read"),401);
  }
});
