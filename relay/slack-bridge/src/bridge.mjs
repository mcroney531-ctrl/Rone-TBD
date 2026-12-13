// Relay -> Slack one-way visibility bridge (pilot #2, plan r4 5e642d72e5537034527332a3ebeac42d).
// Single outbound worker: reads one project's events by the project cursor with an observe-only
// identity, fetches each message, posts it to one private channel. Slack sends nothing back.
// Anything uncertain stops the worker for the operator: cursor anomalies, missing messages or
// thread roots, Slack auth/config errors, unknown delivery outcomes not found by one lookup.
import http from "node:http";
import { openStore, acquireLock } from "./store.mjs";
import { render } from "./render.mjs";
import { slackClient } from "./slack.mjs";
import { relayClient } from "./relay.mjs";

const env = process.env;
const DIR = env.STORE_DIR || "/data";
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmd = process.argv[2] || "run";

if (cmd !== "run") { await cli(cmd, process.argv.slice(3)); process.exit(0); }

for (const k of ["RELAY_URL", "RELAY_TOKEN", "PROJECT_ID", "SLACK_BOT_TOKEN", "SLACK_CHANNEL"]) if (!env[k]) { log(`FATAL missing ${k}`); process.exit(2); }
let lock;
try { lock = acquireLock(DIR); } catch (e) { log(`FATAL another worker holds the lock (${e.message}); exiting`); process.exit(3); }
const store = openStore(DIR);
const slack = slackClient({ token: env.SLACK_BOT_TOKEN, channel: env.SLACK_CHANNEL, base: env.SLACK_API_BASE || "https://slack.com/api", timeoutMs: Number(env.SLACK_TIMEOUT_MS || 10000) });
const relay = relayClient({ url: env.RELAY_URL, token: env.RELAY_TOKEN });
const PROJECT = env.PROJECT_ID, POLL = Number(env.POLL_MS || 5000);
const hooks = env.BRIDGE_TEST_HOOKS === "1";
let lastSuccess = null, status = "starting";

function block(reason) {
  if (!store.get("blocked")) { store.set("blocked", reason); store.set("blocked_at", store.now()); }
  status = "blocked";
  log(`ALERT bridge blocked: ${reason}`);
}
const blocked = () => store.get("blocked");
function crashHook(point, key) {
  if (hooks && env.BRIDGE_CRASH_AT === point && (!env.BRIDGE_CRASH_KEY || key.includes(env.BRIDGE_CRASH_KEY)) && !store.get(`crashed:${point}:${key}`)) {
    store.set(`crashed:${point}:${key}`, "1"); log(`TEST crash at ${point} for ${key}`); process.exit(137);
  }
}

// ---------- health ----------
http.createServer((req, res) => {
  if (req.url !== "/health") { res.writeHead(404).end(); return; }
  const body = { status: blocked() ? "blocked" : status, project: PROJECT, cursor: store.cursor(), start_mode: store.get("start_mode"),
    last_success_at: lastSuccess, blocked_reason: blocked(), blocked_at: store.get("blocked_at"), outputs: Object.fromEntries(store.counts().map((r) => [r.state, r.n])) };
  res.writeHead(blocked() ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify(body));
}).listen(Number(env.PORT || 8080), () => log(`health on :${env.PORT || 8080}/health`));

// ---------- delivery ----------
const meta = (o) => ({ event_type: "relay_output", event_payload: { key: o.key, relay_message_id: o.relay_message_id, relay_thread_id: o.relay_thread_id, role: o.role, chunk: o.chunk } });
function threadTsFor(o) {
  const ownRoot = o.role === "root" || o.relay_thread_id === o.relay_message_id;
  if (ownRoot && o.chunk === 0) return null;
  return store.thread(ownRoot ? o.relay_message_id : o.relay_thread_id);
}
function confirm(o, ts, threadTs) {
  store.tx(() => {
    store.setState(o.output_id, "confirmed", { slack_ts: ts, thread_ts: threadTs ?? undefined });
    if (o.chunk === 0 && (o.role === "root" || o.relay_thread_id === o.relay_message_id)) store.mapThread(o.relay_thread_id, ts);
  });
}
async function resolveUnknown(o, threadTs, detail) {
  let ts;
  try { ts = await slack.lookup(o.key, threadTs); }
  catch (e) {
    // Slack can't be read right now: the outcome is still unknown, not "not found". Stay in
    // 'sending' and look again on the next pass; never resend from here.
    store.setState(o.output_id, "sending", { note: `unknown outcome (${detail}); lookup deferred: ${e.message}` });
    log(`lookup for ${o.key} deferred: ${e.message}`);
    return "pending";
  }
  if (ts) { confirm(o, ts, threadTs); log(`reconciled ${o.key} -> ${ts} after ${detail}`); return "confirmed"; }
  store.setState(o.output_id, "held", { note: `unknown outcome (${detail}); not found by one lookup` });
  block(`held output ${o.output_id} (${o.key}): unknown delivery outcome, not found`);
  return "blocked";
}
async function deliver(o) {
  const threadTs = threadTsFor(o);
  if (threadTs === undefined || (threadTs === null && !(o.chunk === 0 && (o.role === "root" || o.relay_thread_id === o.relay_message_id)))) {
    block(`missing Slack thread mapping for ${o.key}`); return "blocked";
  }
  store.setState(o.output_id, "sending", { thread_ts: threadTs ?? undefined }); // durable before the call
  crashHook("after-sending", o.key);
  const r = await slack.post({ text: o.text, thread_ts: threadTs, meta: meta(o) });
  crashHook("after-post", o.key);
  if (r.kind === "ok") { confirm(o, r.ts, threadTs); log(`posted ${o.key} -> ${r.ts}${threadTs ? ` (thread ${threadTs})` : ""}`); return "confirmed"; }
  if (r.kind === "retry") { store.setState(o.output_id, "planned", { note: r.detail ? `not sent (${r.detail}), retry` : `rate limited, retry after ${r.after}s` }); log(`slack ${r.detail ?? "429"} for ${o.key}; retry in ${r.after}s`); await sleep(r.after * 1000); return "retry"; }
  if (r.kind === "reject") { store.setState(o.output_id, "planned", { note: `rejected: ${r.error}` }); block(`slack rejected ${o.key}: ${r.error}${r.fatal ? " (auth/config)" : ""}`); return "blocked"; }
  return resolveUnknown(o, threadTs, r.detail);
}
async function deliverAll(outs) {
  for (const o0 of outs) {
    const o = store.output(o0.output_id);
    if (o.state === "confirmed") continue;
    if (o.state === "held") { block(`held output ${o.output_id} (${o.key})`); return false; }
    if (o.state === "sending") { if ((await resolveUnknown(o, o.thread_ts, "restart while sending")) !== "confirmed") return false; continue; }
    const r = await deliver(o);
    if (r !== "confirmed") return false;
  }
  return true;
}
async function fetchMessage(mid) {
  const r = await relay.call("get_message", { message_id: mid });
  if (!r.ok) { if (r.error === "not_found") { block(`relay message ${mid} not found`); return null; } throw new Error(`get_message: ${r.error}`); }
  return r.data;
}
function plan(msg, role) {
  const chunks = render(msg, role);
  store.tx(() => chunks.forEach((text, i) => store.planOutput({ key: `${msg.message_id}:${role}:${i}`, relay_message_id: msg.message_id, relay_thread_id: msg.thread_id, role, chunk: i, n_chunks: chunks.length, text })));
}
async function processMessage(e) {
  const mid = e.payload?.message_id, tid = e.payload?.thread_id ?? mid;
  if (!mid) { block(`event ${e.event_id} message.sent without message_id`); return false; }
  // Hydrate an earlier thread root (deploy-time start) before its first reply.
  if (tid !== mid && !store.thread(tid)) {
    let rootOuts = store.outputsFor(tid).filter((o) => o.role === "root");
    if (!rootOuts.length) { const root = await fetchMessage(tid); if (!root) return false; plan(root, "root"); rootOuts = store.outputsFor(tid).filter((o) => o.role === "root"); }
    if (!(await deliverAll(rootOuts))) return false;
  }
  let outs = store.outputsFor(mid).filter((o) => o.role === "message");
  if (!outs.length) { const msg = await fetchMessage(mid); if (!msg) return false; plan(msg, "message"); outs = store.outputsFor(mid).filter((o) => o.role === "message"); }
  return deliverAll(outs);
}

// ---------- reading ----------
async function tick() {
  if (blocked()) return;
  let cursor = store.cursor();
  const r = await relay.call("list_events", { project_id: PROJECT, since_seq: cursor, limit: 50, cursor_domain: "project" });
  if (!r.ok) {
    if (["cursor_out_of_range", "cursor_domain_changed", "not_found", "tool_not_permitted"].includes(r.error)) { block(`list_events: ${r.error}`); return; }
    throw new Error(`list_events: ${r.error}`);
  }
  if (r.data.cursor_domain !== "project") { block(`unexpected cursor_domain ${r.data.cursor_domain}`); return; }
  for (const e of r.data.events) {
    if (e.seq <= cursor) continue;
    if (e.seq !== cursor + 1) { block(`cursor gap: expected ${cursor + 1}, got ${e.seq}`); return; }
    if (e.kind === "message.sent" && !(await processMessage(e))) return;
    store.tx(() => { store.eventDone(e); store.set("cursor", e.seq); });
    cursor = e.seq;
  }
  lastSuccess = new Date().toISOString(); status = "ok";
}

async function startup() {
  const who = await relay.call("whoami", {});
  if (!who.ok) throw new Error(`relay whoami: ${who.error}`);
  if (who.data.scope !== "restricted") { block(`relay identity ${who.data.agent_id} has scope ${who.data.scope}; the bridge requires an observe-only restricted identity`); return; }
  const auth = await slack.authTest();
  if (!auth?.ok) { block(`slack auth.test: ${auth?.error ?? "no response"}`); return; }
  log(`relay identity ${who.data.agent_id} (restricted); slack bot ${auth.user} in ${auth.team}; project ${PROJECT}; channel ${env.SLACK_CHANNEL}`);
  if (store.get("project") && store.get("project") !== PROJECT) { block(`store belongs to project ${store.get("project")}, configured ${PROJECT}`); return; }
  if (store.get("cursor") === null) {
    const mode = env.START;
    if (mode !== "backfill" && mode !== "now") { block("first run needs START=backfill or START=now (owner decision O1)"); return; }
    let start = 0;
    if (mode === "now") { for (;;) { const p = await relay.call("list_events", { project_id: PROJECT, since_seq: start, limit: 500, cursor_domain: "project" }); if (!p.ok) throw new Error(`list_events: ${p.error}`); if (!p.data.events.length) break; start = p.data.events.at(-1).seq; } }
    store.tx(() => { store.set("project", PROJECT); store.set("start_mode", mode); store.set("cursor", start); });
    log(`first run: start_mode=${mode}, cursor=${start}`);
  }
  for (const o of store.outputsInState("sending")) await resolveUnknown(o, o.thread_ts, "restart while sending"); // deferred ones retry in tick
  if (store.outputsInState("held").length) block(`${store.outputsInState("held").length} held output(s) await operator resolution`);
}

let backoff = 1000;
try { await startup(); } catch (e) { log(`startup error: ${e.message}`); }
for (;;) {
  try { await tick(); backoff = 1000; await sleep(blocked() ? 30000 : POLL); }
  catch (e) { log(`transient error: ${e.message}; retry in ${backoff / 1000}s`); await sleep(backoff); backoff = Math.min(backoff * 2, 60000); }
}

// ---------- operator CLI (run inside the service, e.g. via a one-off shell) ----------
async function cli(c, args) {
  const s = openStore(DIR);
  if (c === "status") { console.log(JSON.stringify({ project: s.get("project"), start_mode: s.get("start_mode"), cursor: s.cursor(), blocked: s.get("blocked"), counts: s.counts(), held: s.outputsInState("held") .map((o) => ({ id: o.output_id, key: o.key, note: o.note })) }, null, 2)); return; }
  if (c === "resolve") { const [id, to, ts] = args; const o = s.output(Number(id)); if (!o || !["held", "sending"].includes(o.state)) throw new Error("output not held/sending");
    if (to === "confirmed" && ts) { s.setState(o.output_id, "confirmed", { slack_ts: ts, note: "operator resolved: found in Slack" }); if (o.chunk === 0 && (o.role === "root" || o.relay_thread_id === o.relay_message_id)) s.mapThread(o.relay_thread_id, ts); }
    else if (to === "planned") s.setState(o.output_id, "planned", { note: "operator resolved: not in Slack, resend" });
    else throw new Error("usage: resolve <output_id> confirmed <slack_ts> | resolve <output_id> planned"); console.log("ok"); return; }
  if (c === "clear-block") { if (s.outputsInState("held").length) throw new Error("resolve held outputs first"); s.set("blocked", null); s.set("blocked_at", null); console.log("ok"); return; }
  throw new Error("commands: run | status | resolve | clear-block");
}
