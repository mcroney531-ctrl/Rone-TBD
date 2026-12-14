// Grant (or revoke) exactly one project-access row for an existing restricted agent.
// Pilot #3 only: the single allowed change is chatgpt -> nautilus (participate). Refuses anything else.
// The agent's grant set must equal the approved baseline before anything changes, and the approved
// target after; success is reported only after COMMIT and a re-read on a fresh connection.
// Env: DATABASE_URL, ACTION=grant|revoke, GRANTED_BY. Prints ids and grant sets only, no secrets.
import pg from "pg";
const AGENT = "chatgpt", PROJECT = "nautilus", ACCESS = "participate";
const WITHOUT = { "full-spectrum": "participate" };            // approved set without Nautilus
const WITH = { ...WITHOUT, [PROJECT]: ACCESS };                // approved set with Nautilus
const { ACTION = "grant", GRANTED_BY = "owner:rone" } = process.env;
const log = (...a) => console.log("REH", ...a);
if (!["grant", "revoke"].includes(ACTION)) { log("FAIL refusing: ACTION must be grant or revoke"); process.exit(1); }
const [EXPECT_BEFORE, EXPECT_AFTER] = ACTION === "grant" ? [WITHOUT, WITH] : [WITH, WITHOUT];
const canon = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort()));
const grantsOf = async (c) => canon(Object.fromEntries((await c.query(
  `select project_id, access from agent_project_access where agent_id = $1`, [AGENT])).rows.map((r) => [r.project_id, r.access])));
const fresh = async () => { const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); return c; };

const c = await fresh();
let before, committing = false, committed = false;
try {
  await c.query("begin");
  const a = (await c.query(`select scope from agents where agent_id = $1 for update`, [AGENT])).rows[0];
  if (a?.scope !== "restricted") throw new Error(`agent ${AGENT} missing or not restricted (${a?.scope}); nothing changed`);
  if (!(await c.query(`select 1 from projects where project_id = $1`, [PROJECT])).rowCount) throw new Error(`project ${PROJECT} does not exist; nothing changed`);
  before = await grantsOf(c);
  if (before !== canon(EXPECT_BEFORE)) throw new Error(`grant set is not the approved baseline: have ${before}, expected ${canon(EXPECT_BEFORE)}; nothing changed`);
  if (ACTION === "grant") await c.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, $4)`, [AGENT, PROJECT, ACCESS, GRANTED_BY]);
  else await c.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [AGENT, PROJECT]);
  const inTx = await grantsOf(c);
  if (inTx !== canon(EXPECT_AFTER)) throw new Error(`unexpected result in transaction: ${inTx}; rolled back`);
  committing = true;
  await c.query("commit");
  committed = true; // COMMIT acknowledged by the server
} catch (e) {
  if (!committing) { await c.query("rollback").catch(() => {}); log("FAIL", e.message); await c.end().catch(() => {}); process.exit(1); }
  // COMMIT failed or its acknowledgment was lost: the outcome is unknown. Never success; report the persisted state.
  log("FAIL commit error:", e.message);
}
await c.end().catch(() => {});
// Verify on a fresh connection: the only source of truth for success.
let persisted;
try { const v = await fresh(); persisted = await grantsOf(v); await v.end(); }
catch (e) { log(`FAIL outcome unknown: cannot re-read state (${e.message}). Reconcile by reading the grant set before any retry.`); process.exit(1); }
const ok = committed && persisted === canon(EXPECT_AFTER);
if (ok) { log(`${ACTION} ${AGENT} ${PROJECT} ${ACCESS}: before=${before} after=${persisted} scope=restricted`); log("DONE ok"); process.exit(0); }
const state = persisted === canon(EXPECT_AFTER) ? "the change IS persisted" : persisted === before ? "nothing was persisted" : "UNEXPECTED state";
log(`FAIL persisted=${persisted} (${state}). Reconcile before any retry.`); process.exit(1);
