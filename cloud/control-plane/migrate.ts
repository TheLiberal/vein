import { hashPassword } from "better-auth/crypto";
import { Pool } from "pg";
import { MIGRATIONS } from "./db";

const url = process.env.DATABASE_URL ?? process.env.LOCAL_DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required to run migrations");
  process.exit(1);
}

const isLocal =
  url.includes("127.0.0.1") ||
  url.includes("localhost") ||
  process.argv.includes("--local");

const pool = new Pool({
  connectionString: url,
  ssl: isLocal ? false : { rejectUnauthorized: true },
});

async function run() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const appliedRes = await pool.query<{ name: string }>(
    "SELECT name FROM schema_migrations",
  );
  const applied = new Set(appliedRes.rows.map((r) => r.name));

  // Detect pre-existing databases that had 001..006 applied manually before schema_migrations existed
  const {
    rows: [{ hasAccounts }],
  } = await pool.query<{ hasAccounts: boolean }>(`
    SELECT exists(
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'accounts'
    ) AS "hasAccounts"
  `);

  for (const file of MIGRATIONS) {
    const name = file.replace(/^\//, "");
    if (applied.has(name)) continue;

    // 001..006 are non-IF-NOT-EXISTS legacy migrations; skip marking if accounts already exists and this is initial tracking
    if (
      hasAccounts &&
      applied.size === 0 &&
      /^00[1-6]/.test(name)
    ) {
      await pool.query(
        "INSERT INTO schema_migrations(name) VALUES($1) ON CONFLICT DO NOTHING",
        [name],
      );
      console.log(`[migrate] baselined existing ${name}`);
      continue;
    }

    const sql = await Bun.file(import.meta.dir + file).text();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations(name) VALUES($1)", [
        name,
      ]);
      await client.query("COMMIT");
      console.log(`[migrate] applied ${name}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Optional one-time initial superadmin bootstrap if ops_user is empty
  const bootEmail = process.env.OPS_BOOTSTRAP_EMAIL?.trim().toLowerCase();
  const bootPass = process.env.OPS_BOOTSTRAP_PASSWORD;
  if (bootEmail && bootPass && bootPass.length >= 12) {
    const {
      rows: [{ count }],
    } = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM ops_user",
    );
    if (Number(count) === 0) {
      const userId = crypto.randomUUID();
      const accountId = crypto.randomUUID();
      const passwordHash = await hashPassword(bootPass);
      await pool.query(
        `INSERT INTO ops_user(id, name, email, "emailVerified", "twoFactorEnabled", role, disabled)
         VALUES($1, $2, $3, true, false, 'superadmin', false)`,
        [userId, bootEmail.split("@")[0] || "Superadmin", bootEmail],
      );
      await pool.query(
        `INSERT INTO ops_account(id, "accountId", "providerId", "userId", password)
         VALUES($1, $2, 'credential', $2, $3)`,
        [accountId, userId, passwordHash],
      );
      console.log(`[migrate] bootstrapped initial superadmin ${bootEmail}`);
    }
  }
}

run()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error("[migrate] failed:", err);
    await pool.end().catch(() => {});
    process.exit(1);
  });
