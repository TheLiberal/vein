import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
export type Query = (
  sql: string,
  params?: any[],
) => Promise<Record<string, any>[]>;
export type DB = {
  query: Query;
  transaction<T>(fn: (q: Query) => Promise<T>): Promise<T>;
};
export async function local(): Promise<DB> {
  const db = new PGlite();
  await db.exec(await Bun.file(import.meta.dir + "/001.sql").text());
  await db.exec(await Bun.file(import.meta.dir + "/002.sql").text());
  await db.exec(await Bun.file(import.meta.dir + "/003_auth_teams.sql").text());
  await db.exec(
    await Bun.file(import.meta.dir + "/004_envs_webhooks.sql").text(),
  );
  await db.exec(
    await Bun.file(import.meta.dir + "/005_billing_alerts.sql").text(),
  );
  await db.exec(await Bun.file(import.meta.dir + "/006_scoped_keys.sql").text());
  return {
    query: async (s, p) => (await db.query<Record<string, any>>(s, p)).rows,
    transaction: (fn) =>
      db.transaction((tx) =>
        fn(async (s, p) => (await tx.query<Record<string, any>>(s, p)).rows),
      ),
  };
}
export function catalog(url: string, voter = false): DB {
  const db = postgres(url, {
    ssl: "verify-full",
    prepare: false,
    connect_timeout: voter ? 1 : 5,
    connection: { statement_timeout: voter ? 1200 : 20000 },
  });
  const run =
    (sql: Pick<typeof db, "unsafe">): Query =>
    async (s, p) =>
      Array.from(await sql.unsafe(s, p));
  return {
    query: run(db),
    transaction: async (fn) => (await db.begin((tx) => fn(run(tx)))) as any,
  };
}
