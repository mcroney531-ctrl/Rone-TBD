import { Pool, type PoolClient } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

const ms = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

// Bounded waits are a backstop, not the mechanism: no request should ever
// need a second pooled connection while holding one (see getThread.ts), and
// event writers serialize on one advisory lock (migration 006), so an
// abandoned transaction or stuck lock must surface as an error, not a hang.
// These are request budgets. The migrator sets its own per session (migrate.ts).
export const pool = new Pool({
  connectionString,
  connectionTimeoutMillis: ms("RELAY_POOL_ACQUIRE_TIMEOUT_MS", 10_000), // waiting for a free pooled connection
  lock_timeout: ms("RELAY_LOCK_TIMEOUT_MS", 10_000), // waiting for any row or advisory lock
  idle_in_transaction_session_timeout: ms("RELAY_IDLE_IN_TX_TIMEOUT_MS", 60_000), // a transaction left open with nothing running
});

// Without a listener, a connection error on an idle pooled client (Postgres restart,
// failover, a terminated backend) is an unhandled 'error' event and kills the process.
// pg-pool already discards the broken client; this keeps the process alive.
pool.on("error", (err) => {
  console.error("database: idle client error:", err.message);
});

/**
 * A database failure the caller can act on. `committed` is the important part:
 *  - false:     the write definitely did not happen. Retrying is safe.
 *  - "unknown": the connection was lost while COMMIT was in flight, so the write may
 *               or may not have committed. Retry only with the same idempotency key,
 *               which replays the original if it did commit. Nothing here retries.
 */
export class RelayDbError extends Error {
  constructor(
    public readonly code: "retryable_not_committed" | "outcome_unknown",
    public readonly committed: false | "unknown",
    public readonly reason: string,
    cause?: unknown
  ) {
    super(code, { cause });
  }
}

/** Contention and connection failures worth retrying: lock/statement timeouts, deadlock, serialization, lost connection. */
export const RETRYABLE_SQLSTATES = new Set(["55P03", "57014", "40P01", "40001", "57P01", "57P02", "57P03", "08000", "08003", "08006"]);
// Classified by the error itself, never by "the connection was lost": a callback's own
// error must reach the caller unchanged even if the connection also failed.
function isRetryable(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  if (code && RETRYABLE_SQLSTATES.has(code)) return true;
  const msg = err instanceof Error ? err.message : "";
  return /timeout exceeded when trying to connect|Connection terminated|not queryable/i.test(msg);
}
/**
 * The connection itself is gone or going: admin shutdown, crash, failover, socket loss.
 * Postgres reports a kill as a FATAL error *response* before the socket closes and pg
 * emits 'error', so this can't wait for the event.
 */
const CONNECTION_SQLSTATES = new Set(["57P01", "57P02", "57P03", "08000", "08003", "08006"]);
function isConnectionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  if (code) return CONNECTION_SQLSTATES.has(code);
  const msg = err instanceof Error ? err.message : "";
  return /Connection terminated|not queryable|ECONNRESET|EPIPE|socket hang up/i.test(msg);
}
const reasonOf = (err: unknown) => (err as { code?: string })?.code ?? (err instanceof Error ? err.message.slice(0, 60) : "unknown");

/**
 * Every transaction runs at READ COMMITTED explicitly, whatever the
 * database or role default is. The idempotency claim (idempotency.ts)
 * depends on it: under REPEATABLE READ a losing concurrent insert raises a
 * serialization error instead of replaying the winner.
 *
 * Never retries. Errors that aren't contention or connection failures (for
 * example idempotency_conflict, not_found) pass through unchanged.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    if (isRetryable(err)) throw new RelayDbError("retryable_not_committed", false, "pool_acquire_timeout");
    throw err;
  }
  // A checked-out client gets no pool listener. Its connection can still fail at any
  // moment (including while idle inside this transaction); record it instead of crashing.
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
  };
  client.on("error", onError);
  let commitSent = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await fn(client);
    commitSent = true;
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (!broken && isConnectionError(err)) broken = err as Error;
    // An ordinary error response to COMMIT (serialization failure, deferred constraint)
    // means Postgres did not commit. A connection-level failure while COMMIT was in
    // flight leaves the outcome unknown: Postgres can report a shutdown or failover
    // after the commit is already durable locally.
    const lostDuringCommit = commitSent && (broken !== undefined || isConnectionError(err));
    if (!broken && !commitSent) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        // Never let a failed rollback replace the error the caller needs to see.
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
    }
    if (lostDuringCommit) throw new RelayDbError("outcome_unknown", "unknown", reasonOf(err), err);
    if (isRetryable(err)) throw new RelayDbError("retryable_not_committed", false, reasonOf(err), err);
    throw err;
  } finally {
    client.off("error", onError);
    // A client whose connection failed is destroyed, not returned to the pool.
    client.release(broken);
  }
}

/**
 * bigint seq → JSON number, exactly. Above 2^53 a JavaScript number rounds, and a
 * rounded cursor can skip a committed event, so fail loudly instead.
 */
export function seqNumber(v: unknown): number {
  const n = typeof v === "bigint" ? Number(v) : Number(v as string);
  if (!Number.isSafeInteger(n) || String(v) !== String(n)) throw new Error("seq_out_of_safe_range");
  return n;
}
