import { pool, withTransaction } from "../db.js";
import { generateToken, hashToken } from "../auth.js";

/**
 * Usage:
 *   create-agent <agent_id> <display_name> <claude|gpt|other> --scope all [--label L]
 *   create-agent <agent_id> <display_name> <claude|gpt|other> --scope restricted --grant <project_id>:<observe|participate> [...] [--label L]
 *
 * --scope is required: nothing defaults to unrestricted. For a restricted agent the
 * scope, its grants and the credential are written in one transaction, so no token
 * ever exists for an agent whose restrictions aren't in place yet. Grants never create
 * projects. Prints the plaintext bearer token exactly once; the server stores only its hash.
 */
async function main() {
  const args = process.argv.slice(2);
  const [agentId, displayName, kind] = args;
  const flag = (name: string) => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined; };
  const scope = flag("--scope");
  const label = flag("--label");
  const grants: Array<{ project: string; access: string }> = [];
  args.forEach((a, i) => { if (a === "--grant") { const [project, access] = String(args[i + 1] ?? "").split(":"); grants.push({ project, access }); } });
  const usage = () => { console.error("usage: create-agent <agent_id> <display_name> <claude|gpt|other> --scope all|restricted [--grant project:observe|participate ...] [--label L]"); process.exit(1); };
  if (!agentId || !displayName || !kind || kind.startsWith("--") || (scope !== "all" && scope !== "restricted")) usage();
  if (grants.some((g) => !g.project || (g.access !== "observe" && g.access !== "participate"))) usage();
  if (scope === "all" && grants.length) { console.error("--grant only applies to --scope restricted"); process.exit(1); }

  const token = generateToken();
  await withTransaction(async (c) => {
    const existing = await c.query(`select scope from agents where agent_id = $1`, [agentId]);
    if (existing.rowCount && existing.rows[0].scope !== scope) {
      throw new Error(`agent ${agentId} exists with scope=${existing.rows[0].scope}; change it with set-project-access, not here`);
    }
    await c.query(
      `insert into agents (agent_id, display_name, kind, scope) values ($1, $2, $3, $4)
       on conflict (agent_id) do update set display_name = excluded.display_name`,
      [agentId, displayName, kind, scope]
    );
    for (const g of grants) {
      const p = await c.query(`select 1 from projects where project_id = $1`, [g.project]);
      if (!p.rowCount) throw new Error(`no such project: ${g.project} (grants never create projects)`);
      await c.query(
        `insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, $4)
         on conflict (agent_id, project_id) do update set access = excluded.access, granted_at = now(), granted_by = excluded.granted_by`,
        [agentId, g.project, g.access, process.env.USER ?? "cli"]
      );
    }
    await c.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, $3)`, [agentId, hashToken(token), label ?? `${agentId}-initial`]);
  });

  console.log(`agent_id: ${agentId}  scope: ${scope}${grants.length ? "  grants: " + grants.map((g) => `${g.project}:${g.access}`).join(", ") : ""}`);
  console.log(`token (save this now, it will not be shown again):`);
  console.log(token);
  await pool.end();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await pool.end().catch(() => {});
  process.exit(1);
});
