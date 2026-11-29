import { Pool, type PoolClient } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

export const pool = new Pool({ connectionString });

// Without a listener, a connection error on an idle pooled client (Postgres restart,
// failover, a terminated backend) is an unhandled 'error' event and kills the process.
// pg-pool already discards the broken client; this keeps the process alive.
pool.on("error", (err) => {
  console.error("database: idle client error:", err.message);
});

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  // A checked-out client gets no pool listener. Its connection can still fail at any
  // moment (including while idle inside this transaction); record it instead of crashing.
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (!broken) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        // Never let a failed rollback replace the error the caller needs to see.
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
    }
    throw err;
  } finally {
    client.off("error", onError);
    // A client whose connection failed is destroyed, not returned to the pool.
    client.release(broken);
  }
}
