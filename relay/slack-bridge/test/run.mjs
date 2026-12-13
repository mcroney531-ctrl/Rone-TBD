// Local acceptance tests for the bridge against a real relay (RELAY_DIR: built relay at the
// production commit) on a scratch Postgres (PG_URL, database is created and dropped), and the
// fake Slack server. Covers r4 tests T1 crash windows, T2 unclear timeouts, T3 exclusivity
// (local), T4 outage, T5 stop conditions, T6 permissions + receipts unchanged, plus end to end
// backfill, threading, chunking, redaction and 429 handling. T7 (phone) and T3 on Railway run there.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fakeSlack } from "./fakeslack.mjs";
import { relayClient } from "../src/relay.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), BRIDGE = join(HERE, "../src/bridge.mjs");
const RELAY_DIR = process.env.RELAY_DIR, PG_URL = process.env.PG_URL;
if (!RELAY_DIR || !PG_URL) { console.error("RELAY_DIR and PG_URL required"); process.exit(2); }
const pg = createRequire(join(RELAY_DIR, "package.json"))("pg");
const DBNAME = "bridge_t_" + randomBytes(3).toString("hex"), DB_URL = `${PG_URL}/${DBNAME}`;
const RPORT = 18080, SPORT = 18090, RELAY_URL = `http://127.0.0.1:${RPORT}/mcp`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0, passes = 0;
const check = (ok, label, d) => { console.log(`${ok ? "ok  " : "FAIL"} ${label}${d !== undefined ? "  " + JSON.stringify(d) : ""}`); ok ? passes++ : fails++; };
const procs = [];
async function until(fn, ms = 20000, step = 200) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; }

// ---- render unit checks ----
{
  const { render, splitText } = await import("../src/render.mjs");
  const line = "A&B <tag> filler words for the chunk boundary test.\n";
  const parts = render({ message_id: "m", thread_id: "m", from_agent_id: "a", to_agent_id: "b", body: { text: line.repeat(140) }, created_at: "t" });
  const bodies = parts.map((p) => p.split("\n").slice(1, -2).join("\n"));
  check(parts.length === 3 && bodies.every((b) => !/&(?!amp;|lt;|gt;)|&am(?!p;)|&l(?!t;)|&g(?!t;)/.test(b)), "render: no escaped entity split across parts", { parts: parts.length });
  check(splitText(line.repeat(140)).every((c) => c.endsWith("test.")), "render: parts break at line ends, not mid-sentence");
  check(splitText("x".repeat(7000)).length === 3, "render: a body with no breaks still splits (hard cut)");
  const { redact } = await import("../src/render.mjs");
  const samples = ["xoxb-123456789012-abcdefghijkl", "xapp-1-A0123456789-abcdef", "ghp_" + "a".repeat(36), "github_pat_" + "b".repeat(30), "sk-ant-" + "c".repeat(30), "AKIA" + "ABCDEFGHIJKLMNOP",
    "postgresql://user:pw@db.internal:5432/x", "Bearer " + "d".repeat(40), "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "AGE-SECRET-KEY-1" + "Q".repeat(40)];
  check(samples.every((x) => redact(`before ${x} after`) === "before [redacted] after"), "render: each credential pattern redacted (Slack, GitHub, Anthropic/OpenAI, AWS, DB URLs, bearer, private key, age)", { n: samples.length });
  check(!redact("commit 02bb57b, message f85a0b4993d6696c7e0d81035af15cd6").includes("[redacted]"), "render: ordinary IDs and SHAs are not redacted");
}

// ---- relay ----
const admin = new pg.Client({ connectionString: `${PG_URL}/postgres` }); await admin.connect();
await admin.query(`create database ${DBNAME}`);
const db = new pg.Pool({ connectionString: DB_URL, max: 2 });
async function run(cmd, args, env, cwd) { return new Promise((res) => { const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("exit", (code) => res({ code, out })); }); }
const mig = await run("node", ["dist/scripts/migrate.js"], { DATABASE_URL: DB_URL }, RELAY_DIR);
check(mig.code === 0, "relay migrations 001-009 applied on scratch db");
const relayProc = spawn("node", ["dist/index.js"], { cwd: RELAY_DIR, env: { ...process.env, DATABASE_URL: DB_URL, PORT: String(RPORT), NODE_ENV: "test" }, stdio: "ignore" }); procs.push(relayProc);
check(!!(await until(async () => (await fetch(`http://127.0.0.1:${RPORT}/healthz`).catch(() => null))?.ok)), "relay up");

process.env.DATABASE_URL = DB_URL;
const { provisionAgent } = await import(pathToFileURL(join(RELAY_DIR, "dist/provision.js")).href);
const { withTransaction } = await import(pathToFileURL(join(RELAY_DIR, "dist/db.js")).href);
async function agent(agentId, scope, grants = []) {
  const token = randomBytes(32).toString("base64url");
  await withTransaction((c) => provisionAgent(c, { agentId, displayName: agentId, kind: "other", scope, grants, tokenHash: createHash("sha256").update(token).digest("hex"), label: "bridge-test", grantedBy: "bridge-test" }));
  return token;
}
const P = "bridge-test", OTHER = "bridge-other";
const sender = relayClient({ url: RELAY_URL, token: await agent("t-sender", "all") });
await agent("t-peer", "all");
let k = 0;
async function send(body, opts = {}) { const r = await sender.call("send_message", { project_id: opts.project ?? P, to_agent_id: opts.to ?? "t-peer", body, idempotency_key: `t-${++k}`, ...(opts.reply_to ? { reply_to: opts.reply_to } : {}) }); if (!r.ok) throw new Error("send: " + r.error); return r.data.message_id; }
const m1 = await send({ text: "Root message for the bridge test" });
const m2 = await send({ text: "Reply in thread" }, { reply_to: m1, to: "t-sender" });
const m3 = await send({ text: "L".repeat(7000) });
const m4 = await send({ text: "Structured", patch: { phase: "x" }, criteria: [1, 2, 3] });
const m5 = await send({ text: "secret xoxb-123456789012-abcdefghijkl and <!here> <@U1> a&b" });
const om = await send({ text: "other project" }, { project: OTHER });
const BRIDGE_TOKEN = await agent("t-bridge", "restricted", [{ projectId: P, access: "observe" }]);
const bridgeRelay = relayClient({ url: RELAY_URL, token: BRIDGE_TOKEN });
const receipts = async () => (await db.query(`select message_id, agent_id, state, updated_at from message_receipts order by message_id, agent_id`)).rows.map((r) => JSON.stringify(r)).join("|");

// ---- T6 permissions (before the bridge runs) ----
const perm = async (name, args) => (await bridgeRelay.call(name, args)).error;
check((await perm("send_message", { project_id: P, to_agent_id: "t-peer", body: { text: "x" }, idempotency_key: "b-1" })) === "tool_not_permitted", "T6 bridge identity: send_message refused");
check((await perm("get_inbox", { project_id: P })) === "tool_not_permitted", "T6 bridge identity: get_inbox refused");
check((await perm("ack_message", { message_id: m1, state: "acknowledged" })) !== undefined, "T6 bridge identity: ack_message refused", { error: await perm("ack_message", { message_id: m1, state: "acknowledged" }) });
{ const rErr = await perm("resolve_thread", { thread_id: m1 }); check(rErr === "tool_not_permitted", "T6 bridge identity: resolve_thread refused", { error: rErr }); }
{ const hErr = await perm("publish_handoff", { project_id: P, objective: "must be refused", idempotency_key: "b-h" }); check(hErr === "tool_not_permitted", "T6 bridge identity: publish_handoff refused", { error: hErr }); }
check((await perm("update_project_state", { project_id: P, expected_version: 1, patch: { phase: "x" } })) === "tool_not_permitted", "T6 bridge identity: update_project_state refused");
check((await perm("list_events", { project_id: OTHER })) === "not_found", "T6 bridge identity: other project list_events not_found");
check((await perm("get_message", { message_id: om })) === "not_found", "T6 bridge identity: other project message not_found");

// ---- bridge helpers ----
const slack = fakeSlack(SPORT); await slack.start();
const baseEnv = (dir, extra = {}) => ({ RELAY_URL, RELAY_TOKEN: BRIDGE_TOKEN, PROJECT_ID: P, SLACK_BOT_TOKEN: "xoxb-fake", SLACK_CHANNEL: "CFAKE", SLACK_API_BASE: `http://127.0.0.1:${SPORT}/api`, STORE_DIR: dir, POLL_MS: "300", SLACK_TIMEOUT_MS: "1500", PORT: String(18100 + Math.floor(Math.random() * 800)), START: "backfill", ALERT_MENTION: "U0TESTOWNER", ...extra });
function bridge(env) { const p = spawn("node", ["--no-warnings", BRIDGE, "run"], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }); p.log = ""; p.stdout.on("data", (d) => (p.log += d)); p.stderr.on("data", (d) => (p.log += d)); p.exited = new Promise((r) => p.on("exit", (c) => r(c))); procs.push(p); return p; }
const cli = (dir, ...a) => run("node", ["--no-warnings", BRIDGE, ...a], { STORE_DIR: dir });
const meta = (dir, key) => { let s; try { s = new DatabaseSync(join(dir, "bridge.db")); return s.prepare("select value from meta where key = ?").get(key)?.value ?? null; } catch { return null; } finally { s?.close(); } };
const maxSeq = async () => Number((await db.query(`select coalesce(max(project_seq),0) m from events where project_id = $1`, [P])).rows[0].m);
const caughtUp = (dir) => until(async () => Number(meta(dir, "cursor") ?? -1) === (await maxSeq()), 25000);
const postsFor = (mid) => slack.msgs.filter((m) => m.metadata?.event_payload?.relay_message_id === mid);
const outputs = () => slack.msgs.filter((m) => m.metadata?.event_type === "relay_output");
const alerts = () => slack.msgs.filter((m) => m.metadata?.event_type === "relay_bridge_alert");
const health = async (port) => { const r = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null); return r ? { code: r.status, body: await r.json() } : null; };
const stop = async (p) => { if (p.exitCode === null) { p.kill("SIGTERM"); await p.exited; } };
const tmp = () => mkdtempSync(join(tmpdir(), "bridge-"));

// ---- T0 end to end backfill ----
const before = await receipts();
const A = tmp(); let envA = baseEnv(A); let b = bridge(envA);
check(!!(await caughtUp(A)), "T0 backfill caught up to the project's last event");
check(postsFor(m1).length === 1 && !postsFor(m1)[0].thread_ts, "T0 root posted once, top level");
check(postsFor(m2).length === 1 && postsFor(m2)[0].thread_ts === postsFor(m1)[0].ts, "T0 reply posted once, threaded under its root");
const c3 = postsFor(m3);
check(c3.length === 3 && !c3[0].thread_ts && c3[1].thread_ts === c3[0].ts && c3[2].thread_ts === c3[0].ts && c3[2].text.includes("part 3/3"), "T0 7000-char message split into 3 tracked chunks, parts 2-3 in its thread", { chunks: c3.length });
check(postsFor(m4)[0]?.text.includes("Other structured fields (not shown): patch (object, 1 keys), criteria (list of 3)"), "T0 structured keys summarized");
const t5 = postsFor(m5)[0]?.text ?? "";
check(t5.includes("[redacted]") && !t5.includes("xoxb-1234") && t5.includes("&lt;!here&gt;") && t5.includes("&lt;@U1&gt;") && t5.includes("a&amp;b"), "T0 credential redacted; mentions and markup escaped");
check(b.log.includes("SELFCHECK get_inbox -> tool_not_permitted; update_project_state -> tool_not_permitted; foreign project -> not_found; own project context -> ok"), "T6 startup self-check with the real credential: read-only, blind to other projects");
check(slack.msgs.every((m) => m.text.includes("Visibility projection of the relay. Not authoritative; summaries are lossy.") && m.text.includes("relay message `") && m.unfurl_links === false), "T0 every post carries the label, full relay IDs, unfurls off");
check(new Set(outputs().map((m) => m.metadata.event_payload.key)).size === outputs().length && outputs().length === 7, "T0 7 outputs, every metadata key unique (no duplicates)", { posts: slack.msgs.length });
check(!postsFor(om).length, "T0 nothing from the other project");
check((await receipts()) === before, "T6 receipts unchanged after the bridge read every message");
const h0 = await health(envA.PORT); check(h0?.code === 200 && h0.body.status === "ok" && h0.body.cursor === (await maxSeq()), "T0 /health ok with current cursor", h0?.body);

// ---- T3 exclusivity (local) ----
const b2 = bridge(baseEnv(A));
const code2 = await Promise.race([b2.exited, sleep(8000).then(() => "running")]);
check(code2 === 3 && b2.log.includes("another worker holds the lock"), "T3 a second worker on the same store exits (exclusive lock)", { code: code2 });

// ---- 429 handling ----
slack.faults.push("429");
const m6 = await send({ text: "after a 429" });
check(!!(await caughtUp(A)) && postsFor(m6).length === 1, "Retry-After honoured on 429; posted once");

// ---- T4 outage (connection refused) ----
await slack.stop();
const m7 = await send({ text: "during outage 1" }); const m8 = await send({ text: "during outage 2" }, { reply_to: m7 });
await sleep(6000);
check(Number(meta(A, "cursor")) < (await maxSeq()) && !meta(A, "blocked"), "T4 outage: cursor holds, worker not blocked");
await slack.start();
check(!!(await caughtUp(A)) && postsFor(m7).length === 1 && postsFor(m8).length === 1 && postsFor(m8)[0].thread_ts === postsFor(m7)[0].ts, "T4 after outage: both delivered once, in order, threading intact");
await stop(b);

// ---- T1 crash windows ----
const m9 = await send({ text: "crash after sending saved" });
b = bridge({ ...envA, BRIDGE_TEST_HOOKS: "1", BRIDGE_CRASH_AT: "after-sending", BRIDGE_CRASH_KEY: m9 });
check((await b.exited) === 137 && postsFor(m9).length === 0, "T1a crashed between 'sending' saved and the Slack call; nothing posted");
b = bridge(envA);
check(!!(await until(() => meta(A, "blocked"))) && postsFor(m9).length === 0, "T1a restart: unknown outcome, one lookup, not found -> held and blocked, never resent", { blocked: meta(A, "blocked") });
const hb = await health(envA.PORT); check(hb?.code === 503 && hb.body.status === "blocked", "T1a /health reports blocked (503)");
await stop(b); b = bridge(envA); await sleep(3000);
check(alerts().length === 1, "T5 a restart while still blocked posts no second alert (once per blocked episode)", { alerts: alerts().length });
check(!alerts()[0].text.includes("crash after sending saved"), "T5 the alert carries the stop reason only, no message content");
check(alerts().length === 1 && alerts()[0].text.includes("<@U0TESTOWNER>") && alerts()[0].text.includes("bridge stopped") && !alerts()[0].metadata.event_payload.key, "T5 one alert posted to the channel, mentioning the operator, not counted as an output");
await stop(b);
const held = JSON.parse((await cli(A, "status")).out).held;
await cli(A, "resolve", String(held[0].id), "planned"); await cli(A, "clear-block");
b = bridge(envA);
check(!!(await caughtUp(A)) && postsFor(m9).length === 1, "T1a operator resolved (not in Slack -> resend): delivered exactly once");
await stop(b);
const m10 = await send({ text: "crash after post" });
b = bridge({ ...envA, BRIDGE_TEST_HOOKS: "1", BRIDGE_CRASH_AT: "after-post", BRIDGE_CRASH_KEY: m10 });
check((await b.exited) === 137 && postsFor(m10).length === 1, "T1b crashed after Slack accepted, before confirm");
b = bridge(envA);
check(!!(await caughtUp(A)) && postsFor(m10).length === 1 && !meta(A, "blocked"), "T1b restart: lookup finds the post -> confirmed, no duplicate, not blocked");

// ---- T2 unclear timeouts ----
slack.faults.push("hang-accept");
const m11 = await send({ text: "late accepted" });
check(!!(await caughtUp(A)) && postsFor(m11).length === 1 && !meta(A, "blocked"), "T2a timeout after Slack accepted: lookup reconciles, posted once");
slack.faults.push("hang-noaccept");
const m12 = await send({ text: "timeout never accepted" });
check(!!(await until(() => meta(A, "blocked"))) && postsFor(m12).length === 0, "T2b timeout, not accepted: held for the operator, nothing resent", { blocked: meta(A, "blocked") });
await stop(b);
const held2 = JSON.parse((await cli(A, "status")).out).held; await cli(A, "resolve", String(held2[0].id), "planned"); await cli(A, "clear-block");
b = bridge(envA);
check(!!(await caughtUp(A)) && postsFor(m12).length === 1, "T2b after operator resolution: delivered once");
await stop(b);
check(new Set(outputs().map((m) => m.metadata.event_payload.key)).size === outputs().length, "No duplicate output across all runs", { posts: outputs().length });
b = bridge({ ...envA, VERIFY_ON_START: "1" });
const vline = await until(() => (b.log.match(/VERIFY (\{.*?\})/) || [])[1]);
const v = vline ? JSON.parse(vline) : {};
check(v.missing === 0 && v.duplicate === 0 && v.unexpected === 0 && v.unconfirmed === 0 && v.relay_messages > 0 && v.slack_outputs === v.expected_outputs, "Machine comparison: every relay message accounted for, 0 missing / 0 duplicate / 0 unexpected", v);
await stop(b);

// ---- T5 stop conditions ----
const B = tmp(); const envB = baseEnv(B, { START: "now" });
slack.faults.push("invalid_auth");
b = bridge(envB); await until(() => meta(B, "cursor") !== null);
const m13 = await send({ text: "auth failure" });
check(!!(await until(() => meta(B, "blocked")))?.includes("invalid_auth") && postsFor(m13).length === 0 || (meta(B, "blocked") ?? "").includes("invalid_auth"), "T5 Slack auth error stops the worker", { blocked: meta(B, "blocked") });
await stop(b);
const C = tmp(); const envC = baseEnv(C, { START: "now" });
b = bridge(envC); await until(() => meta(C, "cursor") !== null); await stop(b);
const m14 = await send({ text: "will be missing" });
await db.query(`delete from message_receipts where message_id = $1`, [m14]); await db.query(`delete from messages where message_id = $1`, [m14]);
b = bridge(envC);
check((await until(() => meta(C, "blocked")))?.includes("not found") ?? false, "T5 missing relay message stops the worker", { blocked: meta(C, "blocked") });
await stop(b);
const D2 = tmp(); const envD = baseEnv(D2, { START: "now" });
b = bridge(envD); await until(() => meta(D2, "cursor") !== null); await stop(b);
{ const s = new DatabaseSync(join(D2, "bridge.db")); s.prepare("update meta set value = '99999' where key = 'cursor'").run(); s.close(); }
b = bridge(envD);
check((await until(() => meta(D2, "blocked")))?.includes("cursor_out_of_range") ?? false, "T5 cursor anomaly (out of range) stops the worker", { blocked: meta(D2, "blocked") });
await stop(b);
const E = tmp(); const unrestricted = await agent("t-wide", "all");
b = bridge(baseEnv(E, { RELAY_TOKEN: unrestricted }));
check((await until(() => meta(E, "blocked")))?.includes("requires an observe-only restricted identity") ?? false, "T5 refuses to run with an unrestricted relay identity");
await stop(b);
const H = tmp(); const partTok = await agent("t-part", "restricted", [{ projectId: P, access: "participate" }]);
b = bridge(baseEnv(H, { RELAY_TOKEN: partTok }));
check((await until(() => meta(H, "blocked")))?.includes("self-check failed") ?? false, "T5 self-check stops a participate (not observe-only) identity");
await stop(b);
const F = tmp(); b = bridge(baseEnv(F, { START: "" }));
check((await until(() => meta(F, "blocked")))?.includes("START=backfill or START=now") ?? false, "T5 first run without an explicit start mode (O1) stops");
await stop(b);

// ---- deploy-time start: earlier thread root hydrated before its first new reply ----
const G = tmp(); const envG = baseEnv(G, { START: "now" });
b = bridge(envG); await until(() => meta(G, "cursor") !== null);
const before2 = slack.msgs.length;
const m15 = await send({ text: "late reply to the old root" }, { reply_to: m1, to: "t-sender" });
await caughtUp(G);
const fresh = slack.msgs.slice(before2);
const rootPost = fresh.find((m) => m.metadata.event_payload.relay_message_id === m1 && m.metadata.event_payload.role === "root");
const replyPost = fresh.find((m) => m.metadata.event_payload.relay_message_id === m15);
check(fresh.length === 2 && rootPost && !rootPost.thread_ts && rootPost.text.includes("earlier thread root") && replyPost?.thread_ts === rootPost.ts,
  "Deploy-time start: earlier root hydrated (labelled) then the new reply threaded under it", { posts: fresh.length });
await stop(b);

// ---- missing thread root stops the worker ----
const I = tmp(); const envI = baseEnv(I, { START: "now" });
b = bridge(envI); await until(() => meta(I, "cursor") !== null); await stop(b);
const oldRoot = await send({ text: "root that will vanish" });
{ const s2 = new DatabaseSync(join(I, "bridge.db")); s2.prepare("update meta set value = ? where key = 'cursor'").run(String(await maxSeq())); s2.close(); }
const lateReply = await send({ text: "reply to a vanished root" }, { reply_to: oldRoot, to: "t-sender" });
await db.query(`delete from message_receipts where message_id = $1`, [oldRoot]); await db.query(`update messages set reply_to = null where reply_to = $1`, [oldRoot]);
const rootGone = await db.query(`select 1 from messages where message_id = $1 and thread_id = $1`, [oldRoot]);
await db.query(`delete from messages where message_id = $1`, [oldRoot]).catch(() => {});
b = bridge(envI);
check((await until(() => meta(I, "blocked")))?.includes(`${oldRoot} not found`) ?? false, "T5 missing thread root stops the worker (no orphan reply posted)", { blocked: meta(I, "blocked"), reply_posts: postsFor(lateReply).length });
check(postsFor(lateReply).length === 0, "T5 the orphaned reply was not posted");
await stop(b);

// ---- dry run: renders history, posts nothing, writes no cursor ----
const J = tmp(); const before3 = slack.msgs.length;
b = bridge(baseEnv(J, { DRY_RUN: "1" }));
const pline = await until(() => (b.log.match(/PREVIEW (\{.*\})/) || [])[1]);
const pv = pline ? JSON.parse(pline) : {};
check(pv.slack_control_sequences === 0, "Dry run: no live Slack control sequences in rendered output (mentions/markup escaped)", { control: pv.slack_control_sequences });
check(pv.messages > 0 && pv.redaction_hits >= 1 && slack.msgs.length === before3 && meta(J, "cursor") === null, "Dry run: full history rendered, redaction hit reported, nothing posted, no cursor written", pv);
await stop(b);

// ---- cleanup ----
for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
await slack.stop(); await db.end(); await sleep(500);
await admin.query(`drop database ${DBNAME} with (force)`); await admin.end();
for (const d of [A, B, C, D2, E, F, G, H, I, J]) rmSync(d, { recursive: true, force: true });
console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
