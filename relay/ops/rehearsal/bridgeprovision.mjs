// Provision a Slack bridge observe-only identity from an owner-supplied token HASH (the token
// itself lives only in the bridge's sealed RELAY_TOKEN). Uses the relay's own provisionAgent.
// Env: DATABASE_URL, AGENT_ID, PROJECT, TOKEN_SHA256, GRANTED_BY. Prints no secrets.
const { provisionAgent } = await import(process.cwd() + "/dist/provision.js");
const { withTransaction, pool } = await import(process.cwd() + "/dist/db.js");
const { AGENT_ID, PROJECT, TOKEN_SHA256, GRANTED_BY } = process.env;
const log = (...a) => console.log("REH", ...a);
if (!/^[0-9a-f]{64}$/.test(TOKEN_SHA256 ?? "") || !AGENT_ID || !PROJECT) { log("FAIL bad env"); process.exit(1); }
const one = async (q, p) => (await pool.query(q, p)).rows[0];
if (!(await one(`select 1 from projects where project_id = $1`, [PROJECT]))) { log(`FAIL project ${PROJECT} does not exist`); process.exit(1); }
const existing = await one(`select count(*)::int n from agent_credentials where token_hash = $1`, [TOKEN_SHA256]);
if (existing.n) { log("token hash already provisioned; not issuing again"); }
else await withTransaction((c) => provisionAgent(c, { agentId: AGENT_ID, displayName: "Slack bridge (" + PROJECT + ")", kind: "other", scope: "restricted",
  grants: [{ projectId: PROJECT, access: "observe" }], tokenHash: TOKEN_SHA256, label: "slack-bridge", grantedBy: GRANTED_BY || "slack-bridge" }));
const a = await one(`select agent_id, kind, scope from agents where agent_id = $1`, [AGENT_ID]);
const g = (await pool.query(`select project_id, access from agent_project_access where agent_id = $1 order by project_id`, [AGENT_ID])).rows;
const cr = await one(`select count(*) filter (where revoked_at is null)::int active, count(*)::int total from agent_credentials where agent_id = $1`, [AGENT_ID]);
log(`agent ${JSON.stringify(a)} grants=${JSON.stringify(g)} credentials=${JSON.stringify(cr)} hash_prefix=${TOKEN_SHA256.slice(0, 8)}`);
const ok = a?.scope === "restricted" && g.length === 1 && g[0].project_id === PROJECT && g[0].access === "observe" && cr.active === 1;
log(ok ? "DONE ok" : "FAIL unexpected state");
await pool.end(); process.exit(ok ? 0 : 1);
