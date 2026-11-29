import { pool } from "../db.js";
import { revokeGrant } from "../oauth/provider.js";

/**
 * CLI fallback for the owner page. Needs DATABASE_URL.
 *   oauth-grants list
 *   oauth-grants revoke <grant_id>
 *   oauth-grants revoke-all
 */
async function main() {
  const [op, id] = process.argv.slice(2);
  if (op === "revoke" && id) console.log(`revoked: ${await revokeGrant(id, "cli_revoked", "cli")}`);
  else if (op === "revoke-all") {
    const live = await pool.query(`select grant_id from oauth_grants where revoked_at is null`);
    for (const r of live.rows) await revokeGrant(r.grant_id, "cli_revoked_all", "cli");
    console.log(`revoked ${live.rowCount} grant(s)`);
  } else if (op !== "list") { console.error("usage: oauth-grants list|revoke <grant_id>|revoke-all"); process.exit(1); }
  const g = await pool.query(
    `select g.grant_id, g.agent_id, c.client_name, g.scopes, g.created_at, g.last_used_at, g.refresh_count, g.revoked_at, g.revoked_reason
       from oauth_grants g left join oauth_clients c using (client_id) order by g.created_at desc limit 50`
  );
  for (const r of g.rows) console.log(`${r.grant_id}  ${r.agent_id}  ${r.client_name ?? "-"}  [${r.scopes.join(" ")}]  refreshes=${r.refresh_count}  last_used=${r.last_used_at?.toISOString() ?? "never"}  ${r.revoked_at ? "REVOKED (" + r.revoked_reason + ")" : "active"}`);
  await pool.end();
}
main().catch((err) => { console.error(err); process.exit(1); });
