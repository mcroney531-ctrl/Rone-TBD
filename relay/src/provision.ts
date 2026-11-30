import type { PoolClient } from "pg";

export interface ProvisionRequest {
  agentId: string;
  displayName: string;
  kind: string;
  scope: "all" | "restricted";
  grants: Array<{ projectId: string; access: "observe" | "participate" }>;
  tokenHash: string;
  label: string;
  grantedBy: string;
}

export class ProvisionError extends Error {}

/**
 * Creates or reuses an agent, writes its grants and one credential, inside the caller's
 * transaction. Used by both create-agent and POST /admin/agents.
 *
 * The scope check uses the row the upsert itself returns. That row is locked by this
 * transaction from the upsert until commit, so a concurrent provisioning of the same
 * identity either waits and then sees the committed scope, or is waited on. A separate
 * read before the upsert (the earlier design) could pass while another transaction was
 * creating the agent with a different scope, and then issue a credential for it.
 */
export async function provisionAgent(c: PoolClient, r: ProvisionRequest): Promise<void> {
  const row = await c.query(
    `insert into agents (agent_id, display_name, kind, scope) values ($1, $2, $3, $4)
     on conflict (agent_id) do update set display_name = excluded.display_name
     returning scope`,
    [r.agentId, r.displayName, r.kind, r.scope]
  );
  const actual = row.rows[0].scope;
  if (actual !== r.scope) {
    throw new ProvisionError(`scope_mismatch: agent ${r.agentId} has scope=${actual}, requested ${r.scope}; nothing was issued`);
  }
  for (const g of r.grants) {
    const p = await c.query(`select 1 from projects where project_id = $1`, [g.projectId]);
    if (!p.rowCount) throw new ProvisionError(`no_such_project: ${g.projectId} (grants never create projects)`);
    await c.query(
      `insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, $4)
       on conflict (agent_id, project_id) do update set access = excluded.access, granted_at = now(), granted_by = excluded.granted_by`,
      [r.agentId, g.projectId, g.access, r.grantedBy]
    );
  }
  await c.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, $3)`, [r.agentId, r.tokenHash, r.label]);
}
