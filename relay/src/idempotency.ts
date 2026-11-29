import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

export class IdempotencyConflict extends Error {
  constructor() {
    super("idempotency_conflict");
  }
}

export function hashPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Looks up an existing row for (agentId, idempotencyKey) in `table`.
 * Same key + same payload hash => returns the existing row (caller re-plays it).
 * Same key + different payload hash => throws IdempotencyConflict.
 * No existing row => returns null (caller proceeds to insert).
 */
export async function checkIdempotency(
  client: PoolClient,
  table: "messages" | "handoffs",
  idColumn: string,
  agentId: string,
  idempotencyKey: string,
  requestHash: string,
  /** Messages: keys are unique per (agent, project) since migration 009. Handoffs: per agent. */
  projectId?: string
): Promise<Record<string, unknown> | null> {
  const result = projectId === undefined
    ? await client.query(`select * from ${table} where from_agent_id = $1 and idempotency_key = $2`, [agentId, idempotencyKey])
    : await client.query(`select * from ${table} where from_agent_id = $1 and idempotency_key = $2 and project_id = $3`, [agentId, idempotencyKey, projectId]);
  if (result.rowCount === 0) {
    return null;
  }
  const existing = result.rows[0];
  if (existing.request_hash !== requestHash) {
    throw new IdempotencyConflict();
  }
  return existing;
}

/**
 * Resolves an INSERT ... ON CONFLICT (from_agent_id, idempotency_key) DO NOTHING
 * that inserted nothing: another transaction holds this key. Returns the
 * existing row for a replay, or throws IdempotencyConflict.
 *
 * Correct only under READ COMMITTED, which is why it asserts it. There, the
 * conflicting INSERT waits for the other transaction to finish, and this
 * SELECT, a new statement with a new snapshot, sees its committed row. Under
 * REPEATABLE READ the SELECT would reuse the transaction's first snapshot and
 * miss the row.
 */
export async function resolveConflictingKey(
  client: PoolClient,
  table: "messages" | "handoffs",
  agentId: string,
  idempotencyKey: string,
  requestHash: string,
  projectId?: string
): Promise<Record<string, unknown>> {
  await assertReadCommitted(client);
  const result = projectId === undefined
    ? await client.query(`select * from ${table} where from_agent_id = $1 and idempotency_key = $2`, [agentId, idempotencyKey])
    : await client.query(`select * from ${table} where from_agent_id = $1 and idempotency_key = $2 and project_id = $3`, [agentId, idempotencyKey, projectId]);
  if (result.rowCount === 0) {
    // Unreachable under READ COMMITTED: DO NOTHING only skips a committed or
    // still-open conflicting row, and we waited for the open one to finish.
    throw new Error("idempotency_key_vanished");
  }
  const existing = result.rows[0];
  if (existing.request_hash !== requestHash) {
    throw new IdempotencyConflict();
  }
  return existing;
}

export async function assertReadCommitted(client: PoolClient): Promise<void> {
  const r = await client.query("show transaction_isolation");
  if (r.rows[0].transaction_isolation !== "read committed") {
    throw new Error(`idempotency requires read committed, got ${r.rows[0].transaction_isolation}`);
  }
}
