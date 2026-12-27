import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

export type Query = (
  sql: string,
  params?: any[],
) => Promise<Record<string, any>[]>;

export type DB = {
  query: Query;
  transaction<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close?: () => Promise<void>;
};

export const MIGRATIONS = [
  "/001.sql",
  "/002.sql",
  "/003_auth_teams.sql",
  "/004_envs_webhooks.sql",
  "/005_billing_alerts.sql",
  "/006_scoped_keys.sql",
  "/007_ops_better_auth.sql",
  "/008_customer_better_auth.sql",
  "/009_ops_rbac.sql",
];

function wrapPool(pool: Pool): DB {
  return {
    query: async (s, p) => (await pool.query(s, p)).rows,
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(async (s, p) => (await client.query(s, p)).rows);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export function createDrizzle(url: string, dev = false) {
  const pool = new Pool({
    connectionString: url,
    ssl: dev ? false : { rejectUnauthorized: true },
  });
  const orm = drizzle(pool, { schema });
  return { pool, orm, db: wrapPool(pool) };
}

export async function local(): Promise<DB> {
  const db = new PGlite();
  for (const file of MIGRATIONS) {
    await db.exec(await Bun.file(import.meta.dir + file).text());
  }
  return {
    query: async (s, p) => (await db.query<Record<string, any>>(s, p)).rows,
    transaction: (fn) =>
      db.transaction((tx) =>
        fn(async (s, p) => (await tx.query<Record<string, any>>(s, p)).rows),
      ),
    close: () => db.close(),
  };
}

export async function localPostgres(pool: Pool): Promise<DB> {
  const {
    rows: [{ exists }],
  } = await pool.query<{ exists: boolean }>(`
    select exists (
      select 1 from information_schema.tables
      where table_schema = 'public' and table_name = 'accounts'
    ) as exists
  `);
  if (!exists) {
    for (const file of MIGRATIONS) {
      await pool.query(await Bun.file(import.meta.dir + file).text());
    }
  } else {
    await pool.query(
      await Bun.file(import.meta.dir + "/007_ops_better_auth.sql").text(),
    );
    await pool.query(
      await Bun.file(import.meta.dir + "/008_customer_better_auth.sql").text(),
    );
    await pool.query(
      await Bun.file(import.meta.dir + "/009_ops_rbac.sql").text(),
    );
  }
  return wrapPool(pool);
}

export async function seedDemo(db: DB): Promise<void> {
  const existing = await db.query(
    "select id from accounts where id = 'studio'",
  );
  if (existing.length > 0) return;

  const prodId = "11111111-1111-4111-8111-111111111111";
  const stagingId = "22222222-2222-4222-8222-222222222222";
  const prodOp = "11111111-1111-4111-8111-000000000001";
  const stagingOp = "22222222-2222-4222-8222-000000000002";

  await db.transaction(async (q) => {
    await q("insert into accounts(id, balance) values('studio', 8700)");

    await q(
      `insert into billing_ledger(reference, owner, cents, created_at) values
       ('demo:seed-topup-1', 'studio', 14500, now() - interval '9 days'),
       ('reserve:' || $1, 'studio', -2900, now() - interval '7 days'),
       ('reserve:' || $2, 'studio', -2900, now() - interval '3 days')`,
      [prodId, stagingId],
    );

    await q(
      `insert into tenants(id, owner, name, operation, credential_version, reservation, reserved_at) values
       ($1, 'studio', 'Production', $3, 2, 'captured', now() - interval '7 days'),
       ($2, 'studio', 'Staging', $4, 1, 'captured', now() - interval '3 days')`,
      [prodId, stagingId, prodOp, stagingOp],
    );

    await q(
      `insert into epochs(tenant, epoch, host) values
       ($1, 2, 'iad'),
       ($2, 1, 'iad')`,
      [prodId, stagingId],
    );

    await q(
      `insert into cell_placement(tenant, epoch, backup_at) values
       ($1, 2, now() - interval '4 minutes'),
       ($2, 1, now() - interval '12 minutes')`,
      [prodId, stagingId],
    );

    await q(
      `insert into leases(tenant, epoch, session, expires, ready) values
       ($1, 2, '33333333-3333-4333-8333-333333333331', now() + interval '30 days', true),
       ($2, 1, '33333333-3333-4333-8333-333333333332', now() + interval '30 days', true)`,
      [prodId, stagingId],
    );

    await q(
      `insert into api_keys(id, tenant, digest, credential_version, revoked_at) values
       ('44444444-4444-4444-8444-444444444401', $1, 'demo_digest_prod_primary_01', 2, null),
       ('44444444-4444-4444-8444-444444444402', $1, 'demo_digest_prod_legacy_02', 1, now() - interval '2 days'),
       ('44444444-4444-4444-8444-444444444403', $2, 'demo_digest_staging_primary_01', 1, null)`,
      [prodId, stagingId],
    );
  });
}

export function catalog(url: string, voter = false): DB {
  const pool = new Pool({
    connectionString: url,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: voter ? 1000 : 5000,
    statement_timeout: voter ? 1200 : 20000,
  });
  return wrapPool(pool);
}
