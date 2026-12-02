// Drill check that a restored database runs a working relay, not just holds the right rows.
// Run from relay/ (after `npm run build`) at the production commit, after restore.sh in drill mode:
//   TARGET_DATABASE_URL=... node ops/backup/drill-smoke.mjs
// Refuses to run unless every copied credential has already been scrubbed: it only ever authenticates
// with a drill-only token it creates itself.
import pg from "pg";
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

// Guard: a drill never runs a relay against production credentials.
const leftover = await one(`select count(*)::int n from agent_credentials where agent_id <> 'drill-smoke'`);
if (leftover.n !== 0) { log(`refused: ${leftover.n} copied credentials still present; run restore.sh in drill mode first`); process.exit(2); }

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
