// Local regression tests for the pilot #3 onboarding scripts (projectgrant, bridgeprovision, authzprobe).
// Never run against production. Env: PG_ADMIN (local Postgres admin URL), RELAY_DIR (a built relay
// checkout with dist/ and node_modules, e.g. at 02bb57b). Creates and drops its own database.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import pg from "pg";
const { PG_ADMIN, RELAY_DIR } = process.env;
if (!/@(127\.0\.0\.1|localhost):/.test(PG_ADMIN ?? "")) { console.log("refusing: PG_ADMIN must be local"); process.exit(2); }
const DBN = "onb_test_" + process.pid, DB = PG_ADMIN.replace(/\/[^/]*$/, "/" + DBN), OPS = RELAY_DIR + "/.opstest";
let fails = 0; const t = (ok, label, d) => { console.log(`${ok ? "ok  " : "FAIL"} ${label}${d ? "  " + d : ""}`); if (!ok) fails++; };
const admin = new pg.Client({ connectionString: PG_ADMIN }); await admin.connect();
await admin.query(`create database ${DBN}`);
mkdirSync(OPS, { recursive: true }); for (const f of ["projectgrant", "bridgeprovision", "authzprobe"]) cpSync(new URL(`../${f}.mjs`, import.meta.url), `${OPS}/${f}.mjs`);
const run = (script, env) => { try { return { code: 0, out: execFileSync("node", [`${OPS}/${script}.mjs`], { cwd: RELAY_DIR, env: { ...process.env, DATABASE_URL: DB, ...env }, encoding: "utf8" }) }; }
  catch (e) { return { code: e.status, out: (e.stdout ?? "") + (e.stderr ?? "") }; } };
const db = new pg.Client({ connectionString: DB }); const q = async (s, p) => (await db.query(s, p)).rows;
const grants = async (a) => JSON.stringify((await q(`select project_id, access from agent_project_access where agent_id = $1 order by 1`, [a])).map((r) => r.project_id + ":" + r.access));
const H = (s) => createHash("sha256").update(s).digest("hex");
let relay;
try {
  execFileSync("npm", ["run", "-s", "migrate"], { cwd: RELAY_DIR, env: { ...process.env, DATABASE_URL: DB }, stdio: "ignore" });
  await db.connect();
  await q(`insert into projects (project_id) values ('full-spectrum'), ('fs-slack-bridge-test'), ('nautilus')`);
  await q(`insert into project_state (project_id) values ('full-spectrum'), ('fs-slack-bridge-test'), ('nautilus')`);
  await q(`insert into agents (agent_id, display_name, kind, scope) values ('chatgpt','g','gpt','restricted'), ('slack-bridge','b','other','restricted')`);
  await q(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ('chatgpt','full-spectrum','participate','t'), ('slack-bridge','full-spectrum','observe','t')`);
  await q(`insert into agent_credentials (agent_id, token_hash, label) values ('slack-bridge', $1, 'slack-bridge')`, [H("prod")]);

  // ---- F2: exact baseline enforced before any change ----
  await q(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ('chatgpt','fs-slack-bridge-test','observe','t')`);
  let g0 = await grants("chatgpt"), r = run("projectgrant", {});
  t(r.code === 1 && /not the approved baseline/.test(r.out) && (await grants("chatgpt")) === g0, "F2 grant: unexpected third-project grant refused, nothing changed");
  r = run("projectgrant", { ACTION: "revoke" });
  t(r.code === 1 && /not the approved baseline/.test(r.out) && (await grants("chatgpt")) === g0, "F2 revoke: unexpected baseline refused, nothing changed");
  await q(`delete from agent_project_access where agent_id = 'chatgpt' and project_id = 'fs-slack-bridge-test'`);
  await q(`update agent_project_access set access = 'observe' where agent_id = 'chatgpt' and project_id = 'full-spectrum'`);
  g0 = await grants("chatgpt"); r = run("projectgrant", {});
  t(r.code === 1 && (await grants("chatgpt")) === g0, "F2 grant: wrong access level on full-spectrum refused, nothing changed");
  await q(`update agent_project_access set access = 'participate' where agent_id = 'chatgpt' and project_id = 'full-spectrum'`);
  r = run("projectgrant", {});
  t(r.code === 0 && (await grants("chatgpt")) === '["full-spectrum:participate","nautilus:participate"]', "grant: approved baseline -> approved target", r.code ? r.out : "");
  r = run("projectgrant", {}); t(r.code === 1, "grant again: refused (baseline no longer matches)");
  r = run("projectgrant", { ACTION: "revoke" });
  t(r.code === 0 && (await grants("chatgpt")) === '["full-spectrum:participate"]', "revoke: approved target -> approved baseline");

  // ---- F3: a failed COMMIT never exits 0, and reports persisted state ----
  await q(`create function onb_fail() returns trigger language plpgsql as $$ begin raise exception 'injected commit failure'; end $$`);
  await q(`create constraint trigger onb_fail after insert on agent_project_access deferrable initially deferred for each row execute function onb_fail()`);
  r = run("projectgrant", {});
  t(r.code === 1 && /FAIL commit error/.test(r.out) && /nothing was persisted/.test(r.out) && (await grants("chatgpt")) === '["full-spectrum:participate"]',
    "F3: injected COMMIT failure -> exit 1, persisted state reported (nothing persisted)", r.out.trim().split("\n").pop());
  await q(`drop trigger onb_fail on agent_project_access`); await q(`drop function onb_fail()`);
  // F3b: COMMIT lands but its acknowledgment is lost (test-only preload: the real COMMIT runs, then the client sees an error)
  const pre = `${OPS}/lostack.mjs`;
  writeFileSync(pre, `import { createRequire } from "node:module"; const pg = createRequire(${JSON.stringify(RELAY_DIR + "/package.json")})("pg");
const orig = pg.Client.prototype.query; let done = false;
pg.Client.prototype.query = async function (...a) { if (!done && a[0] === "commit") { done = true; await orig.apply(this, a); throw new Error("Connection terminated unexpectedly (simulated lost acknowledgment)"); } return orig.apply(this, a); };`);
  r = run("projectgrant", { NODE_OPTIONS: `--import ${pre}` });
  t(r.code === 1 && /FAIL commit error/.test(r.out) && /the change IS persisted/.test(r.out) && /Reconcile/.test(r.out) && !/DONE ok/.test(r.out)
    && (await grants("chatgpt")) === '["full-spectrum:participate","nautilus:participate"]',
    "F3b: COMMIT persisted but acknowledgment lost -> exit 1, reports persisted, reconcile, no DONE ok", r.out.trim().split("\n").pop());
  await q(`delete from agent_project_access where agent_id = 'chatgpt' and project_id = 'nautilus'`);

  // ---- F1: credential binding ----
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("prod"), GRANTED_BY: "t" });
  t(r.code === 1 && /belongs to another agent/.test(r.out) && !(await q(`select 1 from agents where agent_id = 'slack-bridge-nautilus'`)).length, "F1: hash of another agent refused before any change");
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("nau"), GRANTED_BY: "t" });
  t(r.code === 0 && r.out.includes(`db_hash_prefix=${H("nau").slice(0, 8)}`) && /bound_to_supplied_hash=true/.test(r.out), "F1: fresh provision, bound, prefix read from database");
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("nau"), GRANTED_BY: "t" });
  t(r.code === 0 && /already provisioned for this agent/.test(r.out), "F1: rerun with same hash and agent is idempotent");
  const n0 = (await q(`select count(*)::int n from agent_credentials where agent_id = 'slack-bridge-nautilus'`))[0].n;
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("other"), GRANTED_BY: "t" });
  t(r.code === 1 && /already has 1 other active/.test(r.out) && (await q(`select count(*)::int n from agent_credentials where agent_id = 'slack-bridge-nautilus'`))[0].n === n0, "F1: second, different hash for the agent refused before any change");
  await q(`update agent_credentials set revoked_at = now() where token_hash = $1`, [H("nau")]);
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("nau"), GRANTED_BY: "t" });
  t(r.code === 1 && /revoked credential/.test(r.out), "F1: revoked hash refused");
  r = run("bridgeprovision", { AGENT_ID: "slack-bridge-nautilus", PROJECT: "nautilus", TOKEN_SHA256: H("nau2"), GRANTED_BY: "t" });
  t(r.code === 0 && /bound_to_supplied_hash=true/.test(r.out), "F1: new hash after revocation provisions and binds");

  // ---- probe, interrupted-run residue and recovery ----
  relay = spawn("node", ["dist/index.js"], { cwd: RELAY_DIR, env: { ...process.env, DATABASE_URL: DB, PORT: "3997" }, stdio: "ignore" });
  for (let i = 0; i < 60; i++) { try { if ((await fetch("http://localhost:3997/healthz")).ok) break; } catch {} await new Promise((s) => setTimeout(s, 500)); }
  const P = { RELAY_URL: "http://localhost:3997/mcp" };
  r = run("authzprobe", P); t(r.code === 0 && (r.out.match(/-> not_found/g) ?? []).length === 4, "probe: own ok, four foreign calls not_found");
  await q(`insert into agent_credentials (agent_id, token_hash, label) values ('slack-bridge-nautilus', $1, 'authz-probe')`, [H("leftover")]);
  r = run("authzprobe", P); t(r.code === 1 && /FAIL no active probe credential left/.test(r.out) && !/list_events/.test(r.out), "residue from an interrupted run is detected before any relay call");
  r = run("authzprobe", { ...P, PROBE_CLEANUP: "1" }); t(r.code === 0 && /revoked 1 probe credential/.test(r.out), "PROBE_CLEANUP revokes the residue");
  r = run("authzprobe", P); t(r.code === 0, "probe passes again after cleanup");
  const live = (await q(`select count(*)::int n from agent_credentials where agent_id = 'slack-bridge-nautilus' and revoked_at is null`))[0].n;
  t(live === 1, "only the bridge credential is active at the end", String(live));
} catch (e) { t(false, "harness error", e.message); }
finally {
  relay?.kill(); await db.end().catch(() => {}); rmSync(OPS, { recursive: true, force: true });
  await admin.query(`drop database if exists ${DBN} with (force)`).catch(() => {}); await admin.end();
}
console.log(fails ? `FAILED ${fails}` : "ALL PASS"); process.exit(fails ? 1 : 0);
