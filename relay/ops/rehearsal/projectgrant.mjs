// Grant (or revoke) exactly one project-access row for an existing restricted agent.
// Pilot #3 only: the single allowed pair is chatgpt -> nautilus (participate). Refuses anything else.
// Env: DATABASE_URL, ACTION=grant|revoke, GRANTED_BY. Prints ids and grant sets only, no secrets.
import pg from "pg";
const AGENT = "chatgpt", PROJECT = "nautilus", ACCESS = "participate";
const { ACTION = "grant", GRANTED_BY = "owner:rone" } = process.env;
const log = (...a) => console.log("REH", ...a);
if (!["grant", "revoke"].includes(ACTION)) { log("FAIL refusing: ACTION must be grant or revoke"); process.exit(1); }
const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
const grantsOf = async () => (await c.query(`select project_id, access from agent_project_access where agent_id = $1 order by project_id`, [AGENT])).rows;
const fmt = (g) => JSON.stringify(Object.fromEntries(g.map((r) => [r.project_id, r.access])));
let ok = false;
try {
  await c.query("begin");
  const a = (await c.query(`select scope from agents where agent_id = $1 for update`, [AGENT])).rows[0];
  if (a?.scope !== "restricted") throw new Error(`agent ${AGENT} missing or not restricted (${a?.scope})`);
  if (!(await c.query(`select 1 from projects where project_id = $1`, [PROJECT])).rowCount) throw new Error(`project ${PROJECT} does not exist`);
  const before = await grantsOf();
  const had = before.find((r) => r.project_id === PROJECT);
  if (ACTION === "grant") {
    if (had) throw new Error(`row already exists (${had.access}); nothing changed`);
    await c.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, $4)`, [AGENT, PROJECT, ACCESS, GRANTED_BY]);
  } else {
    if (!had) throw new Error("no row to revoke; nothing changed");
    await c.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [AGENT, PROJECT]);
  }
  const after = await grantsOf();
  const others = (g) => fmt(g.filter((r) => r.project_id !== PROJECT));
  const want = ACTION === "grant" ? after.some((r) => r.project_id === PROJECT && r.access === ACCESS) : !after.some((r) => r.project_id === PROJECT);
  ok = want && others(before) === others(after) && after.length === before.length + (ACTION === "grant" ? 1 : -1);
  if (!ok) throw new Error(`unexpected result before=${fmt(before)} after=${fmt(after)}`);
  await c.query("commit");
  const projects = (await c.query(`select project_id from projects order by project_id`)).rows.map((r) => r.project_id);
  log(`${ACTION} ${AGENT} ${PROJECT} ${ACCESS}: before=${fmt(before)} after=${fmt(after)} scope=restricted projects=${JSON.stringify(projects)}`);
  log("DONE ok");
} catch (e) {
  await c.query("rollback").catch(() => {});
  log("FAIL", e.message);
}
await c.end(); process.exit(ok ? 0 : 1);
