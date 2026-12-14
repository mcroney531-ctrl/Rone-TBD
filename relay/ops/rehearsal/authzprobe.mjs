// Live authorization probe for the Nautilus bridge identity against REAL projects (pilot #3, G2).
// Pattern from r6check.mjs: a probe-only credential for the same agent, generated in this process,
// stored only as its SHA-256 hash, never printed, revoked before exit (also on failure).
// Authorization is per agent, so this exercises exactly the grants the bridge's own credential gets.
// Env: DATABASE_URL, RELAY_URL (production /mcp). Runs from the relay directory (uses dist/db.js).
// PROBE_CLEANUP=1: recovery after an interrupted run (process killed, database lost): revokes every
// active 'authz-probe' credential of this agent, makes no relay calls, and reports what remains.
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const { pool } = await import(process.cwd() + "/dist/db.js");
const AGENT = "slack-bridge-nautilus", OWN = "nautilus", FOREIGN = ["full-spectrum", "fs-slack-bridge-test"];
let fails = 0;
const check = (ok, label, d) => { console.log(`REH ${ok ? "ok  " : "FAIL"} ${label}${d !== undefined ? "  " + JSON.stringify(d) : ""}`); if (!ok) fails++; };
const one = async (s, p) => (await pool.query(s, p)).rows[0];
async function call(c, name, args) {
  const r = await c.callTool({ name, arguments: args }); const t = r.content?.[0]?.text ?? "{}";
  let p; try { p = JSON.parse(t); } catch { p = { error: t }; }
  return r.isError ? { ok: false, error: p.error ?? t } : { ok: true };
}
if (process.env.PROBE_CLEANUP === "1") {
  const r = await pool.query(`update agent_credentials set revoked_at = now() where agent_id = $1 and label = 'authz-probe' and revoked_at is null`, [AGENT]);
  const s = await one(`select count(*) filter (where revoked_at is null)::int active, count(*) filter (where label = 'authz-probe' and revoked_at is null)::int probe_live from agent_credentials where agent_id = $1`, [AGENT]);
  check(s.probe_live === 0, `cleanup: revoked ${r.rowCount} probe credential(s); none active`, s);
  console.log(`REH ${fails ? "FAIL" : "DONE ok"} cleanup`); await pool.end(); process.exit(fails ? 1 : 0);
}
const a = await one(`select scope, (select json_agg(json_build_object('project', project_id, 'access', access)) from agent_project_access where agent_id = $1) grants,
  (select count(*) from agent_credentials where agent_id = $1 and revoked_at is null)::int active from agents where agent_id = $1`, [AGENT]);
const residue = (await one(`select count(*)::int n from agent_credentials where agent_id = $1 and label = 'authz-probe' and revoked_at is null`, [AGENT])).n;
check(residue === 0, "no active probe credential left from an earlier run (else run PROBE_CLEANUP=1)", { residue });
const pre = a?.scope === "restricted" && a.active === 1 && a.grants?.length === 1 && a.grants[0].project === OWN && a.grants[0].access === "observe";
check(pre, "precondition: restricted, one grant (nautilus observe), one active credential", a);
for (const p of FOREIGN) check(!!(await one(`select 1 x from projects where project_id = $1`, [p])), `foreign project ${p} exists (a real target)`);
if (fails) { await pool.end(); process.exit(1); }
const token = randomBytes(32).toString("hex"), hash = createHash("sha256").update(token).digest("hex");
const cred = await one(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, 'authz-probe') returning credential_id`, [AGENT, hash]);
try {
  const c = new Client({ name: "nautilus-authz-probe", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(process.env.RELAY_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  let r = await call(c, "list_events", { project_id: OWN, since_seq: 0, limit: 1 }); check(r.ok, `own ${OWN} list_events -> ok`, r.error);
  r = await call(c, "get_project_context", { project_id: OWN }); check(r.ok, `own ${OWN} get_project_context -> ok`, r.error);
  for (const p of FOREIGN) {
    r = await call(c, "list_events", { project_id: p, since_seq: 0, limit: 1 }); check(!r.ok && r.error === "not_found", `${p} list_events -> not_found`, r.error ?? "ALLOWED");
    r = await call(c, "get_project_context", { project_id: p }); check(!r.ok && r.error === "not_found", `${p} get_project_context -> not_found`, r.error ?? "ALLOWED");
  }
  await c.close();
} catch (e) { check(false, "probe error", String(e.message).slice(0, 200)); }
finally {
  await pool.query(`update agent_credentials set revoked_at = now() where credential_id = $1 and revoked_at is null`, [cred.credential_id]);
  const after = await one(`select count(*) filter (where revoked_at is null)::int active, count(*) filter (where label = 'authz-probe' and revoked_at is null)::int probe_live from agent_credentials where agent_id = $1`, [AGENT]);
  check(after.active === 1 && after.probe_live === 0, "probe credential revoked; bridge credential still the only active one", after);
}
console.log(`REH ${fails ? "FAIL" : "DONE ok"} fails=${fails}`); await pool.end(); process.exit(fails ? 1 : 0);
