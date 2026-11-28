import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "../db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/scripts -> ../../migrations (repo-root/relay/migrations)
const migrationsDir = join(__dirname, "..", "..", "migrations");

// Serializes concurrent migrators (for example two deploys racing).
const MIGRATION_LOCK_KEY = "hashtext('agent_relay.migrate')";

/**
 * Each migration and its schema_migrations row commit in one transaction,
 * so an interrupted run leaves either both or neither and can simply be
 * re-run. Migration files must therefore be transaction-safe: no
 * BEGIN/COMMIT of their own, no CREATE INDEX CONCURRENTLY, no VACUUM.
 * lock_timeout (set on the pool) bounds how long DDL waits for table locks.
 */
async function main() {
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  const client = await pool.connect();
  try {
    // Under the same lock as the migrations: two concurrent
    // "create table if not exists" calls can still collide.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    await client.query(`
      create table if not exists schema_migrations (
        filename text primary key,
        applied_at timestamptz not null default now()
      )
    `);
    await client.query("COMMIT");

    for (const file of files) {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      try {
        await client.query(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
        const already = await client.query(`select 1 from schema_migrations where filename = $1`, [file]);
        if (already.rowCount && already.rowCount > 0) {
          await client.query("COMMIT");
          console.log(`skip (already applied): ${file}`);
          continue;
        }
        const sql = readFileSync(join(migrationsDir, file), "utf8");
        console.log(`applying: ${file}`);
        await client.query(sql);
        await client.query(`insert into schema_migrations (filename) values ($1)`, [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    client.release();
  }

  console.log("migrations complete");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
