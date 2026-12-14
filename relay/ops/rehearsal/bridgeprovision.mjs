// Provision a Slack bridge observe-only identity from an owner-supplied token HASH (the token
// itself lives only in the bridge's sealed RELAY_TOKEN). Uses the relay's own provisionAgent.
// The supplied hash must end up as the intended agent's only active credential: a hash that exists
// for another agent, or revoked, or an agent that already holds a different active credential, is
// refused before anything changes. The printed prefix is read from the database, not the input.
// Env: DATABASE_URL, AGENT_ID, PROJECT, TOKEN_SHA256, GRANTED_BY. Prints no secrets.
const { provisionAgent } = await import(process.cwd() + "/dist/provision.js");
const { withTransaction, pool } = await import(process.cwd() + "/dist/db.js");
const { AGENT_ID, PROJECT, TOKEN_SHA256, GRANTED_BY } = process.env;
const log = (...a) => console.log("REH", ...a);
const done = async (ok, msg) => { log(msg); await pool.end(); process.exit(ok ? 0 : 1); };
if (!/^[0-9a-f]{64}$/.test(TOKEN_SHA256 ?? "") || !AGENT_ID || !PROJECT) await done(false, "FAIL bad env");
const one = async (q, p) => (await pool.query(q, p)).rows[0];
if (!(await one(`select 1 x from projects where project_id = $1`, [PROJECT]))) await done(false, `FAIL project ${PROJECT} does not exist`);
const byHash = await one(`select agent_id, revoked_at from agent_credentials where token_hash = $1`, [TOKEN_SHA256]);
const others = await one(`select count(*)::int n from agent_credentials where agent_id = $1 and revoked_at is null and token_hash <> $2`, [AGENT_ID, TOKEN_SHA256]);
if (byHash && byHash.agent_id !== AGENT_ID) await done(false, "FAIL refusing: this hash belongs to another agent; nothing changed");
if (byHash && byHash.revoked_at) await done(false, "FAIL refusing: this hash is a revoked credential; nothing changed");
if (others.n) await done(false, `FAIL refusing: ${AGENT_ID} already has ${others.n} other active credential(s); nothing changed`);
if (byHash) log("token hash already provisioned for this agent; not issuing again");
else await withTransaction((c) => provisionAgent(c, { agentId: AGENT_ID, displayName: "Slack bridge (" + PROJECT + ")", kind: "other", scope: "restricted",
  grants: [{ projectId: PROJECT, access: "observe" }], tokenHash: TOKEN_SHA256, label: "slack-bridge", grantedBy: GRANTED_BY || "slack-bridge" }));
const a = await one(`select agent_id, kind, scope from agents where agent_id = $1`, [AGENT_ID]);
const g = (await pool.query(`select project_id, access from agent_project_access where agent_id = $1 order by project_id`, [AGENT_ID])).rows;
const act = (await pool.query(`select token_hash = $2 as matches, left(token_hash, 8) as prefix from agent_credentials where agent_id = $1 and revoked_at is null`, [AGENT_ID, TOKEN_SHA256])).rows;
log(`agent ${JSON.stringify(a)} grants=${JSON.stringify(g)} active_credentials=${act.length} bound_to_supplied_hash=${act.length === 1 && act[0].matches} db_hash_prefix=${act[0]?.prefix ?? "none"}`);
const ok = a?.scope === "restricted" && g.length === 1 && g[0].project_id === PROJECT && g[0].access === "observe" && act.length === 1 && act[0].matches === true;
await done(ok, ok ? "DONE ok" : "FAIL unexpected state");
