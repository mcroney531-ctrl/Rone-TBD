// Pilot #2 Slack feasibility spike (throwaway). Bot token from sealed SLACK_BOT_TOKEN; never printed.
// Checks the plan's gates against a private test channel (SLACK_CHANNEL):
//  G0 auth + granted scopes are exactly chat:write, groups:history
//  G1 post with metadata (relay ids) and unfurls off; escaping/mention neutralization renders as text
//  G2 threaded reply; bot can read thread replies (conversations.replies)
//  G3 bot can read channel history with metadata and find a post by its relay message id (paged)
//  G4 visibility latency: post -> visible in history / replies
//  G5 modest rate check: 8 sequential posts, record any 429 + Retry-After
const T = process.env.SLACK_BOT_TOKEN, C = process.env.SLACK_CHANNEL;
const log = (k, v) => console.log("SPIKE", k, typeof v === "string" ? v : JSON.stringify(v));
if (!T || !C) { log("FAIL", "SLACK_BOT_TOKEN and SLACK_CHANNEL required"); process.exit(1); }
const results = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, body, get = false) {
  const url = "https://slack.com/api/" + method + (get ? "?" + new URLSearchParams(body) : "");
  const res = await fetch(url, get ? { headers: { authorization: "Bearer " + T } } :
    { method: "POST", headers: { authorization: "Bearer " + T, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
  const j = res.status === 429 ? { ok: false, error: "ratelimited" } : await res.json();
  return { status: res.status, retryAfter: res.headers.get("retry-after"), scopes: res.headers.get("x-oauth-scopes"), j };
}
const runId = "spike-" + Date.now().toString(36);
const label = "Visibility projection of the relay. Not authoritative; summaries are lossy.";
const meta = (mid, tid) => ({ event_type: "relay_message", event_payload: { relay_message_id: mid, relay_thread_id: tid, run: runId } });

// G0
const a = await api("auth.test", {});
const granted = (a.scopes ?? "").split(",").map((s) => s.trim()).filter(Boolean).sort();
results.G0 = { ok: a.j.ok, bot_user: a.j.user, team: a.j.team, scopes: granted, exact: JSON.stringify(granted) === JSON.stringify(["chat:write", "groups:history"]) };
log("G0", results.G0);
if (!a.j.ok) process.exit(1);

// G1 root post with metadata + escaping
const rootMid = runId + "-root";
const tricky = "<@U000> <!here> <!channel> &amp; <https://example.com|click> a < b & c > d";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const text1 = `*[spike] claude-a → chatgpt*\n${esc(tricky)}\n_${label}_\nrelay message ${rootMid} · thread ${rootMid}`;
const p1 = await api("chat.postMessage", { channel: C, text: text1, unfurl_links: false, unfurl_media: false, metadata: meta(rootMid, rootMid) });
results.G1 = { ok: p1.j.ok, error: p1.j.error, ts: p1.j.ts, metadata_echoed: !!p1.j.message?.metadata, warnings: p1.j.response_metadata?.warnings };
log("G1", results.G1);
if (!p1.j.ok) process.exit(1);
const rootTs = p1.j.ts;

// G2 threaded reply + read replies
const replyMid = runId + "-reply";
const tPost = Date.now();
const p2 = await api("chat.postMessage", { channel: C, thread_ts: rootTs, text: `*[spike] chatgpt → claude-a* (reply)\n_${label}_\nrelay message ${replyMid} · thread ${rootMid}`, unfurl_links: false, unfurl_media: false, metadata: meta(replyMid, rootMid) });
let seenReplyMs = null, replyMetaOk = false;
for (let i = 0; i < 20 && p2.j.ok; i++) {
  const r = await api("conversations.replies", { channel: C, ts: rootTs, include_all_metadata: "true", limit: "50" }, true);
  if (!r.j.ok) { results.G2 = { ok: false, post_ok: p2.j.ok, replies_error: r.j.error }; break; }
  const hit = r.j.messages.find((m) => m.ts === p2.j.ts);
  if (hit) { seenReplyMs = Date.now() - tPost; replyMetaOk = hit.metadata?.event_payload?.relay_message_id === replyMid; break; }
  await sleep(500);
}
results.G2 ??= { ok: p2.j.ok && seenReplyMs !== null && replyMetaOk, post_ok: p2.j.ok, post_error: p2.j.error, reply_visible_ms: seenReplyMs, reply_metadata_readable: replyMetaOk };
log("G2", results.G2);

// G3 history read + find by relay id with paging
let found = false, pages = 0, histErr = null, rootMetaOk = false, cursor;
const tHist = Date.now(); let seenRootMs = null;
for (let attempt = 0; attempt < 20 && !found; attempt++) {
  cursor = undefined; pages = 0;
  do {
    const h = await api("conversations.history", { channel: C, include_all_metadata: "true", limit: "100", ...(cursor ? { cursor } : {}) }, true);
    pages++;
    if (!h.j.ok) { histErr = h.j.error; break; }
    const hit = h.j.messages.find((m) => m.metadata?.event_payload?.relay_message_id === rootMid);
    if (hit) { found = true; rootMetaOk = hit.ts === rootTs; seenRootMs = Date.now() - tHist; break; }
    cursor = h.j.response_metadata?.next_cursor || undefined;
  } while (cursor && pages < 10);
  if (histErr) break;
  if (!found) await sleep(500);
}
results.G3 = { ok: found && rootMetaOk && !histErr, history_error: histErr, found_by_relay_id: found, ts_matches: rootMetaOk, pages_scanned: pages };
log("G3", results.G3);

// G4 latency summary
results.G4 = { reply_visible_ms: seenReplyMs, root_found_in_history_ms: seenRootMs };
log("G4", results.G4);

// G5 modest sequential rate check
const g5 = { posts: 0, ok: 0, ratelimited: 0, retry_after: [], errors: [] };
for (let i = 0; i < 8; i++) {
  const p = await api("chat.postMessage", { channel: C, thread_ts: rootTs, text: `[spike] rate check ${i + 1}/8 (${runId})`, unfurl_links: false, unfurl_media: false, metadata: meta(`${runId}-rate-${i}`, rootMid) });
  g5.posts++;
  if (p.j.ok) g5.ok++; else if (p.j.error === "ratelimited") { g5.ratelimited++; g5.retry_after.push(p.retryAfter); await sleep(1000 * Number(p.retryAfter || 1)); } else g5.errors.push(p.j.error);
}
results.G5 = g5;
log("G5", g5);

const pass = results.G0.exact && results.G1.ok && results.G2.ok && results.G3.ok && g5.errors.length === 0;
log("SUMMARY", { run: runId, pass, root_ts: rootTs });
