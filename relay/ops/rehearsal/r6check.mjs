// One-shot live check of the R6 authorization boundary in production, with a temporary restricted identity.
// Runs from the relay directory of the deployed R6 build (8d78ec8) as a temporary Railway service in the
// production project. The token exists only in this process's memory: never printed, never stored except as
// its SHA-256 hash, and revoked before exit. Output: REH ok/FAIL lines with counts and IDs only.
//   DATABASE_URL  production Postgres (Railway reference)   RELAY_URL  the production relay's /mcp
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const { pool, withTransaction } = await import(process.cwd() + "/dist/db.js");
const { provisionAgent } = await import(process.cwd() + "/dist/provision.js");

const AGENT = "ops-r6-check", ALLOWED = "fs-ops-checks", FORBIDDEN = "fs-ops-boundary", PEER = "claude-a";
let fails = 0, token = "";
const check = (ok, label, d) => { console.log(`REH ${ok ? "ok  " : "FAIL"} ${label}${d !== undefined ? "  " + JSON.stringify(d) : ""}`); if (!ok) fails++; };
const one = async (s, p) => (await pool.query(s, p)).rows[0];
async function connect(t) { const c = new Client({ name: "r6-live-check", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(process.env.RELAY_URL), { requestInit: { headers: { Authorization: `Bearer ${t}` } } })); return c; }
async function call(c, name, args) {
  const r = await c.callTool({ name, arguments: args }); const t = r.content?.[0]?.text ?? "{}";
  let p; try { p = JSON.parse(t); } catch { p = { error: t }; }
  return r.isError ? { ok: false, error: p.error ?? t } : { ok: true, data: p };
}
async function pageAll(c, project, since = 0) {
  const got = []; let domain = null;
  for (let i = 0; i < 500; i++) {
    const r = await call(c, "list_events", { project_id: project, since_seq: since, limit: 200 });
    if (!r.ok) return { error: r.error };
    domain = r.data.cursor_domain; const ev = r.data.events ?? [];
    if (!ev.length) break;
    for (const e of ev) got.push(Number(e.seq));
    since = Number(ev[ev.length - 1].seq);
  }
  return { got, domain };
}

try {
  console.log(`REH r6check start commit=${process.env.RAILWAY_GIT_COMMIT_SHA ?? "?"} project=${process.env.RAILWAY_PROJECT_NAME ?? "?"}`);
  if (process.env.RAILWAY_PROJECT_NAME !== "agent-relay-cockpit" && process.env.REH_LOCAL !== "1") throw new Error("not the production project");
  const mig = (await one(`select string_agg(left(filename,3), ' ' order by filename) s from schema_migrations`)).s;
  console.log(`REH migrations=${mig}`);
  if (!/\b007\b/.test(mig) || !/\b009\b/.test(mig)) throw new Error("007 and 009 are not both applied");
  const fx = await one(`select message_id, thread_id from messages where project_id = $1 order by created_at limit 1`, [FORBIDDEN]);
  if (!fx) throw new Error(`no message in ${FORBIDDEN}; create the boundary fixture first`);
  const pre = await one(`select count(*)::int n from agent_credentials c join agents a using (agent_id) where a.scope='restricted' and c.revoked_at is null`);
  console.log(`REH active restricted credentials before: ${pre.n}`);

  // Provision with the relay's own reviewed code: scope, grant and credential in one transaction.
  token = randomBytes(32).toString("base64url");
  await withTransaction((c) => provisionAgent(c, { agentId: AGENT, displayName: "Ops R6 check (temporary)", kind: "other", scope: "restricted",
    grants: [{ projectId: ALLOWED, access: "participate" }], tokenHash: createHash("sha256").update(token).digest("hex"), label: "r6-deploy-check", grantedBy: "r6-deploy-check" }));
  console.log(`REH provisioned ${AGENT}: restricted, participate on ${ALLOWED} only`);

  const c = await connect(token);
  const who = await call(c, "whoami", {});
  check(who.ok && who.data?.agent_id === AGENT, "restricted whoami", { agent: who.data?.agent_id });
  // Allowed project: full history in the project-local cursor domain, 1..n with no gaps.
  const n = (await one(`select count(*)::int n from events where project_id = $1`, [ALLOWED])).n;
  const a = await pageAll(c, ALLOWED);
  check(!a.error && a.domain === "project" && a.got.length === n && a.got.every((v, i) => v === i + 1), `allowed project: list_events from 0 pages the full history by project_seq 1..n`, { got: a.got?.length, expected: n, domain: a.domain, error: a.error });
  const ctx = await call(c, "get_project_context", { project_id: ALLOWED });
  check(ctx.ok, "allowed project: get_project_context", ctx.ok ? undefined : { error: ctx.error });
  check((await call(c, "get_inbox", { project_id: ALLOWED })).ok, "allowed project: get_inbox (project-scoped)");
  const s = await call(c, "send_message", { project_id: ALLOWED, to_agent_id: PEER, body: { text: "R6 8d78ec8 restricted-identity check" }, idempotency_key: "r6-check-" + randomBytes(6).toString("hex") });
  check(s.ok && Boolean(s.data?.message_id) && s.data?.seq === undefined, "allowed project (participate): send_message works and returns no global seq", { error: s.error, has_seq: s.data?.seq !== undefined });
  const b = await pageAll(c, ALLOWED, n);
  check(!b.error && b.domain === "project" && b.got.length >= 1 && b.got[0] === n + 1 && b.got.every((v, i) => v === n + 1 + i), "allowed project: continuing from project cursor n returns only the new events, n+1 onward", { got: b.got, from: n, error: b.error });
  const oor = await call(c, "list_events", { project_id: ALLOWED, since_seq: n + 100000, limit: 10 });
  check(!oor.ok && oor.error === "cursor_out_of_range", "allowed project: a cursor beyond the project's newest event -> cursor_out_of_range", { error: oor.error });
  // Forbidden project and a nonexistent one: the same not_found, for every path.
  for (const [label, r] of [
    ["list_events", await call(c, "list_events", { project_id: FORBIDDEN })],
    ["get_project_context", await call(c, "get_project_context", { project_id: FORBIDDEN })],
    ["get_inbox", await call(c, "get_inbox", { project_id: FORBIDDEN })],
    ["get_message (fixture message)", await call(c, "get_message", { message_id: fx.message_id })],
    ["get_thread (fixture thread)", await call(c, "get_thread", { thread_id: fx.thread_id })],
    ["send_message", await call(c, "send_message", { project_id: FORBIDDEN, to_agent_id: PEER, body: { text: "must be refused" }, idempotency_key: "r6-refuse-" + randomBytes(6).toString("hex") })],
    ["list_events on a nonexistent project", await call(c, "list_events", { project_id: "fs-ops-nonexistent-" + randomBytes(4).toString("hex") })],
    ["get_message on a nonexistent ID", await call(c, "get_message", { message_id: "does-not-exist" })],
  ]) check(!r.ok && r.error === "not_found", `forbidden: ${label} -> not_found`, { error: r.error });
  const leaked = (await one(`select count(*)::int n from messages where project_id = $1 and from_agent_id = $2`, [FORBIDDEN, AGENT])).n;
  check(leaked === 0, "nothing was written to the forbidden project by the restricted identity", { rows: leaked });
  await c.close();
} catch (e) {
  check(false, "check aborted", String(e.message).slice(0, 200));
} finally {
  // Revoke the temporary credential and grant, then prove the token no longer works.
  try {
    const r = await pool.query(`update agent_credentials set revoked_at = now() where agent_id = $1 and revoked_at is null`, [AGENT]);
    const g = await pool.query(`delete from agent_project_access where agent_id = $1`, [AGENT]);
    console.log(`REH revoked ${r.rowCount} credential(s) and removed ${g.rowCount} grant(s) for ${AGENT}`);
    if (token) {
      let ok = false, err = "";
      try { const c2 = await connect(token); const w = await call(c2, "whoami", {}); ok = w.ok; err = w.error; await c2.close(); } catch (e) { err = String(e.message).slice(0, 80); }
      check(!ok, "after revocation the temporary credential no longer authenticates", { error: err });
    }
    const post = await one(`select count(*)::int n from agent_credentials c join agents a using (agent_id) where a.scope='restricted' and c.revoked_at is null`);
    check(post.n === 0, "rollback gate: no active restricted credentials remain", { active: post.n });
  } catch (e) { check(false, "revocation step failed", String(e.message).slice(0, 200)); }
  token = "";
  await pool.end();
  console.log(`REH r6check DONE failures=${fails}`);
  process.exit(fails ? 1 : 0);
}
