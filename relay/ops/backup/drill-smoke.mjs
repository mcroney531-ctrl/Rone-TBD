// Drill check that a restored database runs a working relay, not just holds the right rows.
// Run from relay/ (after `npm run build`) at the production commit, after restore.sh in drill mode:
//   TARGET_DATABASE_URL=... node ops/backup/drill-smoke.mjs
// Refuses to run unless (1) restore.sh marked this database as a fully verified drill, (2) every table
// in it is listed in tables.inventory, and (3) every credential table in that inventory is completely
// empty. Then it creates its own drill-only token, the only credential it will use.
import pg from "pg";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.TARGET_DATABASE_URL;
const log = (...a) => console.log("DRILL", ...a);
let failures = 0;
const check = (ok, label, detail) => { log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`); if (!ok) failures++; };
if (!URL_) { log("refused: TARGET_DATABASE_URL is not set"); process.exit(2); }

const db = new pg.Pool({ connectionString: URL_, max: 2 });
const one = async (sql, p) => (await db.query(sql, p)).rows[0];

// Guards: a drill never runs a relay against production credentials, or against an unverified restore.
const refuse = async (why) => { log(`refused: ${why}`); await db.end(); process.exit(2); };
const inv = readFileSync(new URL("./tables.inventory", import.meta.url), "utf8").split("\n")
  .map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/\s+/));
const credential = inv.filter(([k]) => k === "credential").map(([, t]) => t);
const known = new Set(inv.map(([, t]) => t));
const marker = await one(`select to_regclass('drill_meta.verified') is not null as ok`);
if (!marker.ok || !(await one(`select count(*)::int n from drill_meta.verified`)).n) await refuse("this database was not marked as a verified drill by restore.sh");
const tables = (await db.query(`select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')`)).rows.map((r) => r.relname);
const unknown = tables.filter((t) => !known.has(t));
if (unknown.length) await refuse(`tables not in tables.inventory: ${unknown.join(", ")}`);
// Every credential table must be completely empty, this script's own agent included: a credential that
// exists before this run, whatever its label or owner, is not one this run created. (Re-running smoke on
// the same drill database therefore refuses; restore again for a fresh run.)
for (const t of credential.filter((t) => tables.includes(t))) {
  const n = (await one(`select count(*)::int n from public.${t}`)).n;
  if (n !== 0) await refuse(`${n} credential rows already present in ${t} (copied, or left by an earlier run)`);
}

const project = (await one(`select project_id from projects order by created_at limit 1`))?.project_id;
const peer = (await one(`select agent_id from agents where agent_id <> 'drill-smoke' order by created_at limit 1`))?.agent_id;
check(Boolean(project && peer), "restored data has a project and an agent to message", { project: Boolean(project), peer: Boolean(peer) });
const eventsInProject = (await one(`select count(*)::int n from events where project_id = $1`, [project])).n;

const token = randomBytes(32).toString("base64url");
await db.query(`insert into agents (agent_id, display_name, kind) values ('drill-smoke', 'Drill smoke test', 'other') on conflict do nothing`);
await db.query(`insert into agent_credentials (agent_id, token_hash, label) values ('drill-smoke', $1, 'restore drill')`, [createHash("sha256").update(token).digest("hex")]);

const port = String(3800 + Math.floor(Math.random() * 100));
const srv = spawn(process.execPath, ["dist/index.js"], { env: { ...process.env, DATABASE_URL: URL_, PORT: port }, stdio: ["ignore", "pipe", "pipe"] });
let srvLog = ""; srv.stdout.on("data", (d) => (srvLog += d)); srv.stderr.on("data", (d) => (srvLog += d));
let up = false;
for (let i = 0; i < 100 && !up; i++) { up = await fetch(`http://localhost:${port}/healthz`).then((r) => r.ok).catch(() => false); if (!up) await new Promise((r) => setTimeout(r, 200)); }
check(up, "relay starts against the restored database (/healthz)");

if (up) {
  const c = new Client({ name: "restore-drill", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name, args) => { const r = await c.callTool({ name, arguments: args }); return { ok: !r.isError, data: JSON.parse(r.content?.[0]?.text ?? "null") }; };
  const who = await call("whoami", {});
  check(who.ok && who.data?.agent_id === "drill-smoke", "authenticated whoami with the drill-only token");
  const inbox = await call("get_inbox", {});
  check(inbox.ok, "get_inbox");
  const ev = await call("list_events", { project_id: project, since_seq: 0, limit: 500 });
  const got = Array.isArray(ev.data?.events) ? ev.data.events.length : -1;
  check(ev.ok && got === Math.min(eventsInProject, 500), "list_events from 0 returns the restored history", { got, expected: Math.min(eventsInProject, 500) });
  const sent = await call("send_message", { project_id: project, to_agent_id: peer, body: { drill: true }, idempotency_key: "drill-" + randomBytes(6).toString("hex") });
  check(sent.ok && Boolean(sent.data?.message_id), "send_message writes (and the event sequence still advances)");
  await c.close();
}
srv.kill();
check(!/error/i.test(srvLog.replace(/SSL modes|ssl/gi, "")), "relay logged no errors", srvLog.split("\n").filter((l) => /error/i.test(l)).slice(0, 3));
await db.end();
log(`${failures === 0 ? "PASS" : "FAILED"}: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
