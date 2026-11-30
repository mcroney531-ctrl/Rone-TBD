import { Pool, type PoolClient } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

export const pool = new Pool({ connectionString });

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
 * Runs fn inside BEGIN/COMMIT on one pooled client. Never retries.
 *
 * - The client is released exactly once. A client whose connection failed, or whose
 *   ROLLBACK failed, is destroyed instead of returned to the pool.
 * - The caller sees fn's own error. If that error is only pg reporting a connection that
 *   was already lost, the caller sees the original connection error instead. pg's errors
 *   carry no provenance, so this is recognised by message text: an error fn creates itself
 *   with one of those exact messages, after the connection has failed, is also replaced.
 *   No caller does that today.
 * - If COMMIT itself fails because the connection was lost, the transaction may or may not
 *   have committed. This function doesn't claim either; it reports the error as it is.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let rollbackFailure: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (!connectionErrors.has(client)) {
      try {
        await client.query("ROLLBACK");
      } catch (rbErr) {
        // Never let a failed rollback replace the error the caller needs to see.
        rollbackFailure = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        console.error("database: rollback failed; discarding client:", rollbackFailure.message);
      }
    }
    const first = connectionErrors.get(client);
    if (first && first !== err && isConsequentialClientError(err)) throw first;
    throw err;
  } finally {
    client.release(connectionErrors.get(client) ?? rollbackFailure);
  }
}
