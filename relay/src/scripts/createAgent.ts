import { pool, withTransaction } from "../db.js";
import { generateToken, hashToken } from "../auth.js";
import { provisionAgent } from "../provision.js";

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
  await withTransaction((c) => provisionAgent(c, {
    agentId, displayName, kind, scope: scope as "all" | "restricted",
    grants: grants.map((g) => ({ projectId: g.project, access: g.access as "observe" | "participate" })),
    tokenHash: hashToken(token), label: label ?? `${agentId}-initial`, grantedBy: process.env.USER ?? "cli",
  }));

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
