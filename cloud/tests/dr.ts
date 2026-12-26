import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { Service, uuid } from "../control-plane/service";
import { local } from "../control-plane/db";
import { Quorum } from "../control-plane/quorum";
import { digest } from "../route";
import { broker, Loopback } from "../grant-broker/broker";
import { credentials } from "../host-agent/agent";
export async function fleet() {
  const catalog = await local();
  const voters = await Promise.all([local(), local(), local()]);
  for (const db of voters)
    await db.query(
      await Bun.file(import.meta.dir + "/../control-plane/voter.sql").text(),
    );
  const quorum = new Quorum(voters);
  const service = new Service(
    catalog,
    uuid(),
    uuid(),
    { iad: "https://a.test", ohio: "https://b.test" },
    4,
    false,
    quorum,
  );
  await catalog.query("insert into accounts values('test',2900)");
  const { tenant: id } = await service.provision("test", "dr", uuid());
  const session = uuid(),
    proof = uuid();
  const { lineage } = await service.heartbeat(
    id,
    "iad",
    1,
    session,
    true,
    proof,
  );
  const adapter = new Loopback(),
    db = new Database(":memory:"),
    operator = uuid(),
    token = uuid(),
    standby = uuid();
  const serve = broker(
    db,
    adapter,
    new Map([
      [await digest(token), "iad"],
      [await digest(standby), "ohio"],
    ]),
    operator,
    async (route, b) => {
      if (route === "/grant-check")
        return quorum.verify(b.id, b.epoch, b.host, b.session);
      if (route === "/seal") return quorum.seal(b.id, b.epoch);
      if (route === "/retired") return service.retire(b.id, b.epoch, b.host);
      throw Error(route);
    },
  );
  async function grant(auth = token, epoch = 1, key = session) {
    const old = {
      GRANT_TOKEN: process.env.GRANT_TOKEN,
      GRANT_URL: process.env.GRANT_URL,
    };
    try {
      process.env.GRANT_TOKEN = auth;
      process.env.GRANT_URL = "https://broker.test/grant";
      return await credentials(id, epoch, key, ((url: URL, init: RequestInit) =>
        serve(new Request(url, init))) as typeof fetch);
    } finally {
      for (const [k, v] of Object.entries(old))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  }
  const retire = async (body: object, auth = operator) =>
    serve(
      new Request("https://broker.test/retire", {
        method: "POST",
        headers: { authorization: "Bearer " + auth },
        body: JSON.stringify(body),
      }),
    );
  const expire = async () => {
    for (const v of voters) await v.query("update votes set expires=now()");
    await catalog.query("update leases set expires=now()");
  };
  const target = { id, lineage, epoch: 1, host: "ohio", version: 1 };
  const keys = await grant();
  expect(adapter.keys.has(keys.AWS_ACCESS_KEY_ID)).toBeTrue();
  return {
    target,
    proof,
    keys,
    grant,
    retire,
    expire,
    service,
    quorum,
    voters,
    session,
    adapter,
    token,
    standby,
    db,
  };
}
