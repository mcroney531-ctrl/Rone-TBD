import { pool } from "../db.js";

/**
 * R6 access management. Run with database access only; there is no HTTP endpoint for this.
 *
 *   set-project-access restrict <agent_id>
 *   set-project-access unrestrict <agent_id>
 *   set-project-access grant <agent_id> <project_id> <observe|participate>
 *   set-project-access revoke <agent_id> <project_id>
 *   set-project-access show <agent_id>
 *
 * Changes take effect on the agent's next request: access is checked per call, never cached.
 */
async function main() {
  const [op, agentId, projectId, access] = process.argv.slice(2);
  const by = process.env.USER ?? "cli";
  const usage = () => { console.error("usage: set-project-access restrict|unrestrict|grant|revoke|show <agent_id> [project_id] [observe|participate]"); process.exit(1); };
  if (!op || !agentId) usage();
  const agent = await pool.query(`select agent_id from agents where agent_id = $1`, [agentId]);
  if (agent.rowCount === 0) { console.error(`no such agent: ${agentId}`); process.exit(1); }

  if (op === "restrict" || op === "unrestrict") {
    const changed = await pool.query(`update agents set scope = $2 where agent_id = $1 and scope is distinct from $2`, [agentId, op === "restrict" ? "restricted" : "all"]);
    // list_events cursors are global for unrestricted callers and per-project for restricted
    // ones, so a scope change invalidates every cursor this agent holds. No change, no warning.
    if (changed.rowCount) console.log(`note: ${agentId}'s list_events cursors changed meaning; its consumers must restart from since_seq 0 (de-duplicating by event_id). Callers that pass cursor_domain get cursor_domain_changed instead of a silent skip.`);
  } else if (op === "grant") {
    if (!projectId || (access !== "observe" && access !== "participate")) usage();
    const p = await pool.query(`select 1 from projects where project_id = $1`, [projectId]);
    if (p.rowCount === 0) { console.error(`no such project: ${projectId} (grants never create projects)`); process.exit(1); }
    await pool.query(
      `insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, $4)
       on conflict (agent_id, project_id) do update set access = excluded.access, granted_at = now(), granted_by = excluded.granted_by`,
      [agentId, projectId, access, by]
    );
  } else if (op === "revoke") {
    if (!projectId) usage();
    await pool.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [agentId, projectId]);
  } else if (op !== "show") usage();

  const s = await pool.query(`select scope from agents where agent_id = $1`, [agentId]);
  const g = await pool.query(`select project_id, access, granted_at, granted_by from agent_project_access where agent_id = $1 order by project_id`, [agentId]);
  console.log(`${agentId}: scope=${s.rows[0].scope}`);
  for (const r of g.rows) console.log(`  ${r.project_id}  ${r.access}  (${r.granted_by}, ${r.granted_at.toISOString()})`);
  if (s.rows[0].scope === "all" && g.rowCount) console.log("  note: scope=all, so these grants have no effect until the agent is restricted");
  await pool.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
