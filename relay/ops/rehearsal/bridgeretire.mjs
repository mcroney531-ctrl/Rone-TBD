// Retire a Slack bridge test identity: revoke its active credentials and remove its project
// grants. Keeps the agent row (residue). Env: DATABASE_URL, AGENT_ID. Prints no secrets.
import pg from "pg";
const { AGENT_ID } = process.env;
const log = (...a) => console.log("REH", ...a);
if (!AGENT_ID || AGENT_ID === "slack-bridge" || !/^slack-bridge-(test|nautilus)$/.test(AGENT_ID)) { log("FAIL refusing: only slack-bridge-test or slack-bridge-nautilus may be retired here"); process.exit(1); }
const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
await c.query("begin");
const rev = await c.query(`update agent_credentials set revoked_at = now() where agent_id = $1 and revoked_at is null`, [AGENT_ID]);
const gr = await c.query(`delete from agent_project_access where agent_id = $1`, [AGENT_ID]);
await c.query("commit");
const st = (await c.query(`select a.scope, (select count(*) from agent_credentials x where x.agent_id = a.agent_id and x.revoked_at is null)::int active,
  (select count(*) from agent_project_access p where p.agent_id = a.agent_id)::int grants from agents a where a.agent_id = $1`, [AGENT_ID])).rows[0];
const prod = (await c.query(`select (select count(*) from agent_credentials x where x.agent_id = 'slack-bridge' and x.revoked_at is null)::int active,
  (select json_agg(json_build_object('project', project_id, 'access', access)) from agent_project_access where agent_id = 'slack-bridge') grants`)).rows[0];
const restricted = (await c.query(`select a.agent_id, count(*)::int n from agent_credentials x join agents a using (agent_id) where a.scope = 'restricted' and x.revoked_at is null group by a.agent_id order by 1`)).rows;
log(`revoked=${rev.rowCount} grants_removed=${gr.rowCount} ${AGENT_ID}=${JSON.stringify(st)} slack-bridge=${JSON.stringify(prod)} active_restricted_credentials=${JSON.stringify(restricted)}`);
const ok = st.active === 0 && st.grants === 0 && prod.active === 1;
log(ok ? "DONE ok" : "FAIL unexpected state"); await c.end(); process.exit(ok ? 0 : 1);
