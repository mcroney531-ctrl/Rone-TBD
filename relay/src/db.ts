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

/**
 * The first connection error each client reported. Recorded by one listener attached
 * when the pool creates the client, so there is no moment (idle, checking out, inside a
 * transaction, between queries) when an error event has no listener and kills the
 * process. Only the first error is kept: later ones ("not queryable", a second
 * termination notice) are consequences, not causes.
 */
const connectionErrors = new WeakMap<object, Error>();

pool.on("connect", (client) => {
  client.on("error", (err: Error) => {
    if (!connectionErrors.has(client)) connectionErrors.set(client, err);
  });
});

// pg-pool already discards an idle client whose connection fails; this just logs it.
pool.on("error", (err) => {
  console.error("database: idle client error:", err.message);
});

/** Errors pg raises only because the connection was already lost, which hide the real cause. */
function isConsequentialClientError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : "";
  return (
    m === "Client has encountered a connection error and is not queryable" ||
    m === "Client was closed and is not queryable" ||
    m === "Connection terminated unexpectedly"
  );
}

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
/** Contention that leaves the session usable: lock or statement timeout, deadlock, serialization failure. */
const CONTENTION_SQLSTATES = new Set(["55P03", "57014", "40P01", "40001"]);
/**
 * The session or connection is gone: admin shutdown, crash, failover, idle-session or
 * idle-in-transaction timeout, protocol failure. Postgres reports these as a FATAL error
 * *response* before the socket closes and pg emits 'error', so they can't wait for the event.
 */
const CONNECTION_SQLSTATES = new Set(["57P01", "57P02", "57P03", "57P04", "57P05", "25P03", "08000", "08001", "08003", "08004", "08006", "08007", "08P01"]);
/** Node socket failures, which pg passes through with the system error code. */
const TRANSPORT_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED"]);
/** Everything a caller can treat as "retryable": contention or a lost connection. */
export const RETRYABLE_SQLSTATES = new Set([...CONTENTION_SQLSTATES, ...CONNECTION_SQLSTATES]);

export function isConnectionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  // A coded error is classified by its code alone: a constraint or data error whose text
  // happens to mention "not queryable" is not a lost connection.
  if (code) return CONNECTION_SQLSTATES.has(code) || TRANSPORT_CODES.has(code);
  // pg's own errors for an already-lost connection carry no code; recognise them by message.
  const msg = err instanceof Error ? err.message : "";
  return /Connection terminated|not queryable|ECONNRESET|EPIPE|socket hang up/i.test(msg);
}
// Classified by the error itself, never by "the connection was lost": a callback's own
// error must reach the caller unchanged even if the connection also failed.
export function isRetryable(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  if (code && CONTENTION_SQLSTATES.has(code)) return true;
  if (isConnectionError(err)) return true;
  const msg = err instanceof Error ? err.message : "";
  return /timeout exceeded when trying to connect/i.test(msg);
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
    // Nothing ran yet. Name the real cause: a server shutdown is not a pool timeout.
    if (isRetryable(err)) {
      const timedOut = /timeout exceeded when trying to connect/i.test(err instanceof Error ? err.message : "");
      throw new RelayDbError("retryable_not_committed", false, timedOut ? "pool_acquire_timeout" : reasonOf(err), err);
    }
    throw err;
  }
  let broken: Error | undefined;
  let rollbackFailure: Error | undefined;
  let commitSent = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await fn(client);
    // A connection already known to be dead can't receive COMMIT, so the write definitely
    // didn't happen. Say so, rather than "outcome unknown".
    const deadBeforeCommit = connectionErrors.get(client);
    if (deadBeforeCommit) throw deadBeforeCommit;
    commitSent = true;
    const done = await client.query("COMMIT");
    // Postgres answers COMMIT with ROLLBACK when the transaction had already failed (fn
    // caught an SQL error and carried on). Nothing was written.
    if (done.command !== "COMMIT") throw new RelayDbError("retryable_not_committed", false, "commit_rolled_back");
    // An acknowledged COMMIT is durable even if the connection fails right after.
    return result;
  } catch (err) {
    // Postgres reports a kill as an error *response* before the socket closes and the
    // client emits 'error', so a connection-class error marks the client broken directly.
    broken = connectionErrors.get(client) ?? (isConnectionError(err) ? (err as Error) : undefined);
    // An ordinary error response to COMMIT (serialization failure, deferred constraint)
    // means Postgres did not commit. A connection-level failure while COMMIT was in
    // flight leaves the outcome unknown: Postgres can report a shutdown or failover
    // after the commit is already durable locally.
    const lostDuringCommit = commitSent && broken !== undefined;
    if (!broken && !commitSent) {
      try {
        await client.query("ROLLBACK");
      } catch (rbErr) {
        // Never let a failed rollback replace the error the caller needs to see.
        rollbackFailure = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        console.error("database: rollback failed; discarding client:", rollbackFailure.message);
      }
    }
    // fn's own error stands. pg's "not queryable" after a lost connection is replaced by
    // the connection error that caused it. pg's errors carry no provenance, so this is
    // recognised by message text: an error fn creates itself with one of those exact
    // messages, after the connection has failed, is also replaced. No caller does that.
    const first = connectionErrors.get(client);
    const primary = first && first !== err && isConsequentialClientError(err) ? first : err;
    if (lostDuringCommit) throw new RelayDbError("outcome_unknown", "unknown", reasonOf(primary), primary);
    if (isRetryable(primary)) throw new RelayDbError("retryable_not_committed", false, reasonOf(primary), primary);
    throw primary;
  } finally {
    // Released exactly once. A client whose connection failed, or whose ROLLBACK
    // failed, is destroyed, not returned to the pool.
    client.release(connectionErrors.get(client) ?? broken ?? rollbackFailure);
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
