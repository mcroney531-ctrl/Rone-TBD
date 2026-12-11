// API-level rehearsal checks against a relay started by rehearse.sh on a rehearsal database.
// Prints REH ok/FAIL lines with counts and IDs only, never message bodies or tokens. Exit 1 on any FAIL.
import pg from "pg";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [cmd, ...a] = process.argv.slice(2);
const URL_ = process.env.RELAY_URL, DB = process.env.DATABASE_URL;
let fails = 0;
const check = (ok, label, d) => { console.log(`REH ${ok ? "ok  " : "FAIL"} ${cmd}: ${label}${d !== undefined ? "  " + JSON.stringify(d) : ""}`); if (!ok) fails++; };
async function connect(token) { const c = new Client({ name: "rehearsal", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })); return c; }
async function call(c, name, args) {
  const r = await c.callTool({ name, arguments: args }); const t = r.content?.[0]?.text ?? "{}";
  let p; try { p = JSON.parse(t); } catch { p = { error: t }; }
  return r.isError ? { ok: false, error: p.error ?? t } : { ok: true, data: p };
}
const db = new pg.Pool({ connectionString: DB, max: 2 });
const rows = async (s, p) => (await db.query(s, p)).rows;

// Pages list_events from 0 to the end; returns the cursor values in order (seq, or project_seq for restricted callers).
async function pageAll(c, project) {
  const got = []; let since = 0, domain = null;
  for (let i = 0; i < 1000; i++) {
    const r = await call(c, "list_events", { project_id: project, since_seq: since, limit: 200 });
    if (!r.ok) return { error: r.error };
    domain = r.data.cursor_domain ?? "global(pre-R6)";
    const ev = r.data.events ?? [];
    if (!ev.length) break;
    for (const e of ev) got.push(Number(e.seq));
    since = Number(ev[ev.length - 1].seq);
  }
  return { got, domain };
}

const cmdsMap = {
  // Unrestricted caller: identity, inbox, full event history per project from cursor 0, one write.
  async smoke(token) {
    const c = await connect(token);
    const who = await call(c, "whoami", {});
    check(who.ok, "whoami with the rehearsal-only token", { agent: who.data?.agent_id });
    check((await call(c, "get_inbox", {})).ok, "get_inbox");
    const projects = (await rows(`select project_id from projects order by created_at`)).map((r) => r.project_id);
    let total = 0, bad = 0, domains = new Set();
    for (const p of projects) {
      const want = (await rows(`select seq from events where project_id = $1 order by seq`, [p])).map((r) => Number(r.seq));
      const { got, domain, error } = await pageAll(c, p);
      const same = !error && got.length === want.length && got.every((v, i) => v === want[i]);
      total += want.length; domains.add(domain);
      if (!same) { bad++; check(false, `list_events from 0 for project ${projects.indexOf(p) + 1}/${projects.length}`, { got: got?.length, expected: want.length, domain, error }); }
    }
    check(bad === 0, `list_events from cursor 0 returns every event of every project, complete and in order`, { projects: projects.length, events: total, domain: [...domains].join(",") });
    const peer = (await rows(`select agent_id from agents where agent_id not like 'reh-%' order by created_at limit 1`))[0]?.agent_id;
    const before = Number((await rows(`select coalesce(max(seq),0) m from events`))[0].m);
    const s = await call(c, "send_message", { project_id: projects[0], to_agent_id: peer, body: { rehearsal: true }, idempotency_key: "reh-" + randomBytes(6).toString("hex") });
    const after = (await rows(`select seq from events where seq > $1 order by seq`, [before])).map((r) => Number(r.seq));
    check(s.ok && Boolean(s.data?.message_id), "send_message writes");
    check(after.length > 0 && after[0] > before, "the write's event lands above the previous maximum seq", { before, new_events: after.length });
    await c.close();
    console.log(`REH smoke: ${projects.length} projects, ${total} events paged`);
  },
  // OAuth must not exist when OAUTH_ENABLED is unset.
  async oauthOff() {
    const origin = new URL(URL_).origin;
    for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/authorize", "/token", "/register", "/owner/"]) {
      const r = await fetch(origin + p, { method: p === "/token" || p === "/register" ? "POST" : "GET", redirect: "manual" }).catch((e) => ({ status: "error " + e.message }));
      check(r.status === 404, `OAuth disabled: ${p} -> 404`, { status: r.status });
    }
  },
  // Restricted caller on production data: allowed project readable in its own cursor domain; everything else not_found.
  async boundary(token, allowed, forbidden) {
    const c = await connect(token);
    check((await call(c, "whoami", {})).ok, "restricted whoami");
    const wantP = Number((await rows(`select count(*) n from events where project_id = $1`, [allowed]))[0].n);
    const { got, domain, error } = await pageAll(c, allowed);
    const gapfree = !error && got.every((v, i) => v === i + 1);
    check(!error && domain === "project" && got.length === wantP && gapfree, "allowed project: list_events pages the full history by project_seq 1..n", { got: got?.length, expected: wantP, domain, error });
    check((await call(c, "list_events", { project_id: forbidden })).error === "not_found", "forbidden project: list_events -> not_found");
    check((await call(c, "get_project_context", { project_id: forbidden })).error === "not_found", "forbidden project: get_project_context -> not_found");
    const fm = (await rows(`select message_id, thread_id from messages where project_id = $1 order by created_at limit 1`, [forbidden]))[0];
    if (fm) {
      check((await call(c, "get_message", { message_id: fm.message_id })).error === "not_found", "forbidden project's message: get_message -> not_found");
      check((await call(c, "get_thread", { thread_id: fm.thread_id })).error === "not_found", "forbidden project's thread: get_thread -> not_found");
    } else console.log("REH boundary: forbidden project has no messages; by-ID checks skipped");
    check((await call(c, "get_message", { message_id: "does-not-exist" })).error === "not_found", "nonexistent message -> same not_found");
    const peer = (await rows(`select agent_id from agents where scope = 'all' order by created_at limit 1`))[0].agent_id;
    const s = await call(c, "send_message", { project_id: forbidden, to_agent_id: peer, body: { rehearsal: true }, idempotency_key: "reh-" + randomBytes(6).toString("hex") });
    check(s.error === "not_found", "forbidden project: send_message -> not_found", { error: s.error });
    await c.close();
  },
  // One idempotency key used by one agent in two projects (possible only after 009). Prints both message IDs.
  async crossKeySetup(token, p1, p2) {
    const c = await connect(token);
    const peer = (await rows(`select agent_id from agents where agent_id not like 'reh-%' order by created_at limit 1`))[0].agent_id;
    const m1 = await call(c, "send_message", { project_id: p1, to_agent_id: peer, body: { rehearsal: "cross-key" }, idempotency_key: "reh-dup" });
    const m2 = await call(c, "send_message", { project_id: p2, to_agent_id: peer, body: { rehearsal: "cross-key" }, idempotency_key: "reh-dup" });
    check(m1.ok && m2.ok && m1.data.message_id !== m2.data.message_id, "after 009 one key creates one message per project", { distinct: m1.data?.message_id !== m2.data?.message_id });
    console.log(`REHKEY ${m1.data?.message_id} ${m2.data?.message_id} ${peer}`);
    await c.close();
  },
  // Older code on a 009 database: a retry of the reused key replays its own project's message or answers
  // idempotency_conflict, and never returns the other project's message.
  async crossKeyReplay(token, p1, p2, id1, id2, peer) {
    const c = await connect(token);
    for (const [p, own, other] of [[p1, id1, id2], [p2, id2, id1]]) {
      const r = await call(c, "send_message", { project_id: p, to_agent_id: peer, body: { rehearsal: "cross-key" }, idempotency_key: "reh-dup" });
      const outcome = r.ok ? (r.data.message_id === own ? "replayed own project's message" : r.data.message_id === other ? "RETURNED THE OTHER PROJECT'S MESSAGE" : "created a new message") : r.error;
      check((r.ok && r.data.message_id === own) || r.error === "idempotency_conflict", `retry of the reused key in project ${p === p1 ? 1 : 2}: own message or idempotency_conflict`, { outcome });
    }
    await c.close();
  },
  async authFails(token, label) {
    let ok = false, err = "";
    try { const c = await connect(token); const r = await call(c, "whoami", {}); ok = r.ok; err = r.error; await c.close(); } catch (e) { err = String(e.message).slice(0, 80); }
    check(!ok, `${label}: the credential no longer authenticates`, { error: err });
  },
  async authWorks(token, label) { const c = await connect(token); check((await call(c, "whoami", {})).ok, `${label}: still authenticates`); await c.close(); },
};

if (!cmdsMap[cmd]) { console.error("unknown " + cmd); process.exit(2); }
try { await cmdsMap[cmd](...a); } catch (e) { check(false, "unexpected error", String(e.message).slice(0, 160)); }
await db.end();
process.exit(fails ? 1 : 0);
