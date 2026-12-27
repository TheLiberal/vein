import { test, expect, beforeAll } from "bun:test";
import Stripe from "stripe";
import { local } from "../control-plane/db";
import { Service, uuid } from "../control-plane/service";
import { Billing } from "../control-plane/billing";
import { verify } from "../route";
import { Lease } from "../host-agent/agent";
import { allowed } from "../host-agent/egress";
import { prefix, choose } from "../host-agent/backup";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
let s: Service;
const signer = uuid();
beforeAll(async () => {
  const db = await local();
  await db.query(
    "insert into accounts values('one',2900),('two',5800),('billing',0)",
  );
  s = new Service(
    db,
    uuid(),
    signer,
    {
      iad: "https://iad.test",
      ohio: "https://ohio.test",
    },
    254,
    true,
  );
}, 30000);
test("concurrent holds, stable operation, no overspend", async () => {
  const op = uuid();
  const [a, b] = await Promise.all([
    s.provision("one", "alpha", op),
    s.provision("one", "alpha", op),
  ]);
  expect(a.tenant).toBe(b.tenant);
  await expect(s.provision("one", "alpha2", uuid())).rejects.toMatchObject({
    status: 402,
  });
  expect(
    (await s.db.query("select balance from accounts where id='one'"))[0]
      .balance,
  ).toBe(0);
});
test("key isolation, revocation and exclusive ownership", async () => {
  const [a, b] = await Promise.all(
    ["A", "B"].map((n) => s.provision("two", n, uuid())),
  );
  const id = a.tenant;
  const k = await s.changeKey("two", id);
  expect((await verify(await s.snapshot(id), id, signer)).keys).toHaveLength(1);
  await expect(s.changeKey("one", id, k.keyId)).rejects.toMatchObject({
    status: 404,
  });
  await expect(s.changeKey("two", b.tenant, k.keyId)).rejects.toMatchObject({
    status: 404,
  });
  await s.changeKey("two", id, k.keyId);
  expect((await verify(await s.snapshot(id), id, signer)).keys).toHaveLength(0);
  const grant = await s.heartbeat(id, "iad", 1, uuid());
  const other = await s.heartbeat(b.tenant, "iad", 1, uuid());
  for (const key of ["admin", "event", "signing"] as const)
    expect(grant[key]).not.toBe(other[key]);
  await expect(s.heartbeat(id, "iad", 1, uuid())).rejects.toMatchObject({
    status: 409,
  });
  await expect(s.promote(id, 1, "ohio", 3)).rejects.toMatchObject({
    status: 409,
  });
  await s.db.query("update leases set expires=now() where tenant=$1", [id]);
  await expect(s.promote(id, 1, "ohio", 2)).rejects.toMatchObject({
    status: 409,
  });
  await expect(s.promote(id, 1, "ohio", 3)).rejects.toMatchObject({
    status: 409,
  });
  await s.retire(id, 1, "ohio");
  await expect(s.promote(id, 1, "ohio", 3)).rejects.toMatchObject({
    status: 409,
  });
  await s.staged(id, 1, "ohio", grant.lineage, "a".repeat(64));
  expect(await s.promote(id, 1, "ohio", 3)).toBe(2);
  await expect(s.heartbeat(id, "iad", 1, uuid())).rejects.toMatchObject({
    status: 409,
  });
  const replacement = await s.heartbeat(id, "ohio", 2, uuid());
  expect(replacement.version).toBe(3);
  expect(replacement.ingress).not.toBe(grant.ingress);
  expect(other.ingress).not.toBe(grant.ingress);
});
test("signed webhook retries credit one session only", async () => {
  const stripe = new Stripe("sk_test_" + uuid()),
    secret = uuid(),
    billing = new Billing(s, stripe, secret);
  const op = uuid();
  await s.db.query(
    "insert into checkout(owner,cents,operation) values('billing',2900,$1)",
    [op],
  );
  const payload = JSON.stringify({
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: "cs_demo",
        payment_intent: "pi_test",
        metadata: { vein_operation: op },
        mode: "payment",
        currency: "usd",
        amount_total: 2900,
        payment_status: "paid",
        client_reference_id: "billing",
        livemode: false,
      },
    },
  });
  const sig = await stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
  });
  await expect(billing.fulfill(payload + " ", sig)).rejects.toMatchObject({
    status: 400,
  });
  await Promise.all([
    billing.fulfill(payload, sig),
    billing.fulfill(payload, sig),
  ]);
  expect(
    (await s.db.query("select balance from accounts where id='billing'"))[0]
      .balance,
  ).toBe(2900);
  for (const [type, amount, status, balance] of [
    ["charge.dispute.created", 2900, "needs_response", 0],
    ["charge.dispute.closed", 2900, "won", 2900],
    ["charge.refunded", 400, "succeeded", 2500],
  ] as const) {
    const payload = JSON.stringify({
      id: uuid(),
      type,
      livemode: false,
      data: {
        object: {
          payment_intent: "pi_test",
          currency: "usd",
          amount,
          status,
          ...(type === "charge.refunded" ? { amount_refunded: amount } : {}),
        },
      },
    });
    const sig = await stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
    });
    await billing.fulfill(payload, sig);
    await billing.fulfill(payload, sig);
    expect(
      (await s.db.query("select balance from accounts where id='billing'"))[0]
        .balance,
    ).toBe(balance);
  }
});
test("lease cannot resurrect after expiry", () => {
  let time = 0;
  const l = new Lease(() => time);
  expect(l.active()).toBeFalse();
  l.renew(0);
  time = 9000;
  expect(l.active()).toBeFalse();
  expect(() => l.renew(time)).toThrow();
});
test("private, metadata, mapped IPv6 and invalid addresses denied", () => {
  for (const a of [
    "0.0.0.0",
    "10.1.1.1",
    "172.16.0.1",
    "192.168.3.4",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "fc00::1",
    "::1",
    "fe80::a",
    "::ffff:127.0.0.1",
    "not-ip",
  ])
    expect(allowed(a)).toBeFalse();
  expect(allowed("1.1.1.1")).toBeTrue();
});
test("missing restore cannot initialize a replacement", async () => {
  const dir = await mkdtemp(tmpdir() + "/vein-test-");
  try {
    expect(() => prefix("../", 2)).toThrow();
    await expect(choose(dir, uuid(), uuid())).rejects.toThrow(
      "no valid restore",
    );
  } finally {
    await rm(dir, { recursive: true });
  }
});
test("failed journal invalidation cannot report a successful revocation", async () => {
  const [tenant] = await s.db.query("select id from tenants where owner='one'");
  const k = await s.changeKey("one", tenant.id);
  await expect(
    s.changeKey("one", tenant.id, k.keyId, async () => {
      throw Error("offline");
    }),
  ).rejects.toThrow("offline");
  const route = await verify(await s.snapshot(tenant.id), tenant.id, signer);
  expect(route.keys).toHaveLength(1);
  await s.changeKey("one", tenant.id, k.keyId, async (version) => {
    expect(version).toBe(route.version + 1);
  });
  await expect(
    verify(await s.snapshot(tenant.id), uuid(), signer),
  ).rejects.toThrow();
});
test("an unstarted cell expires and releases funds only once", async () => {
  const service = new Service(s.db, uuid(), uuid(), {
    iad: "https://iad.test",
  });
  await s.db.query("insert into accounts values('new',2900)");
  const { tenant } = await service.provision("new", "north", uuid());
  await expect(service.changeKey("new", tenant)).rejects.toMatchObject({
    status: 425,
  });
  await s.db.query(
    "update tenants set reserved_at=now()-interval '20 minutes' where id=$1",
    [tenant],
  );
  await service.releaseExpired();
  await service.releaseExpired();
  expect(
    (await s.db.query("select balance from accounts where id='new'"))[0]
      .balance,
  ).toBe(2900);
  await expect(
    service.heartbeat(tenant, "iad", 1, uuid()),
  ).rejects.toMatchObject({ status: 404 });
});
import { ingest } from "../edge-gateway/direct";
import { sealEventKey, digest } from "../route";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
test("Ohio fallback journals before dispatch, stops on journal failure", async () => {
  const initial = process.env.ROUTE_SECRET;
  try {
    process.env.ROUTE_SECRET = signer;
    const tenant = uuid(),
      raw = await sealEventKey(tenant + "." + "1".repeat(64), signer);
    const req = () =>
      new Request("https://direct.test/e/" + raw, {
        method: "POST",
        body: JSON.stringify([{ name: "created", id: "order-1" }]),
      });
    const lookup = async () => ({
      tenant,
      epoch: 1,
      version: 2,
      keys: [await digest(raw)],
      expires: Date.now() + 10000,
      origin: "https://origin.test",
    });
    const calls: string[] = [];
    const client = {
      send: async () => {
        calls.push("write");
      },
    } as unknown as DynamoDBClient;
    const send = async () => {
      calls.push("send");
    };
    const response = await ingest(req(), client, lookup, send);
    expect(response.status).toBe(200);
    expect(calls).toEqual(["write", "send", "write"]);
    await expect(
      ingest(
        req(),
        {
          send: async () => {
            throw Error("offline");
          },
        } as unknown as DynamoDBClient,
        lookup,
        send,
      ),
    ).rejects.toThrow("offline");
    expect(calls).toHaveLength(3);
  } finally {
    if (initial === undefined) delete process.env.ROUTE_SECRET;
    else process.env.ROUTE_SECRET = initial;
  }
});

test("clone reservations reuse a funded cell and enforce remaining capacity", async () => {
  await s.db.query("insert into accounts values('imports',2900)");
  const op = uuid();
  const cell = await s.reserveImport("imports", op, "owner", "iad");
  expect(await s.reserveImport("imports", op, "owner", "iad")).toBe(cell);
  expect(
    await s.db.query(
      "select kind from environments where cell=$1 and workspace=cell",
      [cell],
    ),
  ).toEqual([{ kind: "production" }]);
  await expect(
    s.reserveImport("imports", uuid(), "owner", "iad"),
  ).rejects.toMatchObject({ status: 402 });
});
