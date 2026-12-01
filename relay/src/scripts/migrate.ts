import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isConnectionError, pool } from "../db.js";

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
 *
 * Budgets are the migrator's own, not the request budgets on the pool:
 *  - waiting for another migrator (the advisory lock): MIGRATE_LOCK_WAIT_MS, default 5 minutes
 *  - waiting for a table lock inside a migration: MIGRATE_DDL_LOCK_TIMEOUT_MS, default 30 s
 *  - no idle-in-transaction limit (a migration's statements run back to back)
 * lock_timeout bounds lock *acquisition* only; once a lock is held, the statement runs to completion.
 */
const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};
const LOCK_WAIT_MS = envMs("MIGRATE_LOCK_WAIT_MS", 5 * 60_000);
const DDL_LOCK_MS = envMs("MIGRATE_DDL_LOCK_TIMEOUT_MS", 30_000);
async function main() {
  // MIGRATE_UNTIL=005 stops after 005_*.sql (tests and rehearsals build a pre-006 database).
  const until = process.env.MIGRATE_UNTIL;
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => !until || f.slice(0, until.length) <= until)
    .sort();
  const client = await pool.connect();
  let broken: Error | undefined;
  client.on("error", (e) => { broken = e; });
  const lockThenDdl = async () => {
    await client.query(`set local lock_timeout = ${LOCK_WAIT_MS}`);
    await client.query(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    await client.query(`set local lock_timeout = ${DDL_LOCK_MS}`);
  };
  try {
    await client.query("set idle_in_transaction_session_timeout = 0");
    // Under the same lock as the migrations: two concurrent
    // "create table if not exists" calls can still collide.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await lockThenDdl();
    await client.query(`
      create table if not exists schema_migrations (
        filename text primary key,
        applied_at timestamptz not null default now()
      )
    `);
    await client.query("COMMIT");

    for (const file of files) {
      let committing = false;
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      try {
        await lockThenDdl();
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
        committing = true;
        await client.query("COMMIT");
        committing = false;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A lost connection while COMMIT was in flight: Postgres may have committed. The
        // migration and its ledger row commit together, so the ledger says which.
        if (committing && (broken || isConnectionError(err))) {
          throw new Error(`migration ${file}: connection lost while COMMIT was in flight; outcome unknown. ` +
            `Check schema_migrations for ${file} from a new connection: if the row is there it committed, and a rerun skips it. (${msg})`);
        }
        // An error *response* to COMMIT (a deferred constraint, a serialization failure)
        // means Postgres did not commit.
        if (committing) throw new Error(`migration ${file}: COMMIT was rejected, so nothing was applied: ${msg}`);
        // Report the migration's own error even if the rollback itself fails (lost connection).
        let rolledBack = "was rolled back";
        try { await client.query("ROLLBACK"); } catch { rolledBack = "left uncommitted (connection lost; Postgres discards it)"; }
        throw new Error(`migration ${file} failed and ${rolledBack}: ${msg}`);
      }
    }
  } finally {
    client.release(broken);
  }

  console.log("migrations complete");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
