import { Pool, type PoolClient } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

// Bounded waits are a backstop, not the mechanism: no request should ever
// need a second pooled connection while holding one (see getThread.ts), and
// event writers serialize on one advisory lock (migration 006), so an
// abandoned transaction or stuck lock must surface as an error, not a hang.
export const pool = new Pool({
  connectionString,
  connectionTimeoutMillis: 10_000, // waiting for a free pooled connection
  lock_timeout: 10_000, // waiting for any row or advisory lock
  idle_in_transaction_session_timeout: 60_000, // a transaction left open with nothing running
});

/**
 * Every transaction runs at READ COMMITTED explicitly, whatever the
 * database or role default is. The idempotency claim (idempotency.ts)
 * depends on it: under REPEATABLE READ a losing concurrent insert raises a
 * serialization error instead of replaying the winner.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
