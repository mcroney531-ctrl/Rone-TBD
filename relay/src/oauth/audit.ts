import { pool } from "../db.js";

/**
 * Grant and passkey changes. Payloads are allowlisted by the callers: identifiers,
 * client names, hosts, scopes and reasons only. Never a token, code, verifier,
 * challenge, session value or passkey material.
 */
export async function audit(kind: string, actor: string, payload: Record<string, unknown>): Promise<void> {
  // Never throws: a failed audit write must not block or undo the security action it
  // records (revocation in particular runs before its audit). The failure is logged instead.
  try {
    await pool.query(`insert into audit_log (kind, actor, payload) values ($1, $2, $3)`, [kind, actor, JSON.stringify(payload)]);
  } catch (err) {
    console.error(`audit write failed for ${kind}:`, err instanceof Error ? err.message : err);
  }
}
