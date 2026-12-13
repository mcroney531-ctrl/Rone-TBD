// Pilot #2 spike extension: paginated reads + read rate limits (throwaway). Token from sealed
// SLACK_BOT_TOKEN, never printed. Uses the first run's root (ROOT_TS, ROOT_MID) in SLACK_CHANNEL.
//  P1 add 2 top-level markers + 11 threaded posts so the known root/replies sit beyond page 1
//  P2 conversations.replies limit=100: returned count vs total (detects any per-request cap)
//  P3 conversations.replies paged with limit=3: find a known early reply beyond page 1
//  P4 conversations.history paged with limit=1: find the known root by relay id beyond page 1
//  P5 6 back-to-back history reads + 6 replies reads: record 429s / Retry-After
const T = process.env.SLACK_BOT_TOKEN, C = process.env.SLACK_CHANNEL, ROOT_TS = process.env.ROOT_TS, ROOT_MID = process.env.ROOT_MID;
const log = (k, v) => console.log("SPIKE2", k, typeof v === "string" ? v : JSON.stringify(v));
if (!T || !C || !ROOT_TS || !ROOT_MID) { log("FAIL", "env missing"); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, body, get = false) {
  const url = "https://slack.com/api/" + method + (get ? "?" + new URLSearchParams(body) : "");
  const res = await fetch(url, get ? { headers: { authorization: "Bearer " + T } } :
    { method: "POST", headers: { authorization: "Bearer " + T, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
  const j = res.status === 429 ? { ok: false, error: "ratelimited" } : await res.json();
  return { status: res.status, retryAfter: res.headers.get("retry-after"), j };
}
const run = "spike2-" + Date.now().toString(36);
const meta = (mid) => ({ event_type: "relay_message", event_payload: { relay_message_id: mid, relay_thread_id: ROOT_MID, run } });
// P1
const p1 = { top: 0, thread: 0, errors: [] };
for (let i = 0; i < 2; i++) { const p = await api("chat.postMessage", { channel: C, text: `[spike2] pagination marker ${i + 1}/2 (${run})`, unfurl_links: false, unfurl_media: false, metadata: meta(`${run}-marker-${i}`) }); p.j.ok ? p1.top++ : p1.errors.push(p.j.error); }
for (let i = 0; i < 11; i++) { const p = await api("chat.postMessage", { channel: C, thread_ts: ROOT_TS, text: `[spike2] pagination filler ${i + 1}/11 (${run})`, unfurl_links: false, unfurl_media: false, metadata: meta(`${run}-fill-${i}`) }); p.j.ok ? p1.thread++ : p1.errors.push(p.j.error); }
log("P1", p1);
await sleep(1500);
// P2
const all = await api("conversations.replies", { channel: C, ts: ROOT_TS, include_all_metadata: "true", limit: "100" }, true);
const parent = all.j.messages?.[0];
log("P2", { ok: all.j.ok, error: all.j.error, returned: all.j.messages?.length, reply_count_on_parent: parent?.reply_count, has_more: all.j.has_more, full_set: all.j.ok && all.j.messages.length === (parent?.reply_count ?? -1) + 1 });
// P3 known early reply = first run's rate post 0
const target = ROOT_MID.replace(/-root$/, "") + "-rate-0";
let cursor, pages = 0, foundPage = null, err = null;
do {
  const r = await api("conversations.replies", { channel: C, ts: ROOT_TS, include_all_metadata: "true", limit: "3", ...(cursor ? { cursor } : {}) }, true);
  pages++;
  if (!r.j.ok) { err = r.j.error + (r.retryAfter ? ` retry-after ${r.retryAfter}` : ""); break; }
  if (r.j.messages.some((m) => m.metadata?.event_payload?.relay_message_id === target)) { foundPage = pages; }
  cursor = r.j.response_metadata?.next_cursor || undefined;
} while (cursor && pages < 20);
log("P3", { target, pages_scanned: pages, found_on_page: foundPage, beyond_page_1: foundPage > 1, error: err });
// P4 root by relay id in history, limit=1
cursor = undefined; pages = 0; foundPage = null; err = null;
do {
  const h = await api("conversations.history", { channel: C, include_all_metadata: "true", limit: "1", ...(cursor ? { cursor } : {}) }, true);
  pages++;
  if (!h.j.ok) { err = h.j.error + (h.retryAfter ? ` retry-after ${h.retryAfter}` : ""); break; }
  if (h.j.messages.some((m) => m.metadata?.event_payload?.relay_message_id === ROOT_MID && m.ts === ROOT_TS)) { foundPage = pages; break; }
  cursor = h.j.response_metadata?.next_cursor || undefined;
} while (cursor && pages < 20);
log("P4", { pages_scanned: pages, found_on_page: foundPage, beyond_page_1: foundPage > 1, error: err });
// P5 back-to-back reads
const p5 = { history: { ok: 0, ratelimited: 0, retry_after: [] }, replies: { ok: 0, ratelimited: 0, retry_after: [] }, errors: [] };
for (let i = 0; i < 6; i++) {
  const h = await api("conversations.history", { channel: C, limit: "15" }, true);
  if (h.j.ok) p5.history.ok++; else if (h.j.error === "ratelimited") { p5.history.ratelimited++; p5.history.retry_after.push(h.retryAfter); } else p5.errors.push(h.j.error);
  const r = await api("conversations.replies", { channel: C, ts: ROOT_TS, limit: "15" }, true);
  if (r.j.ok) p5.replies.ok++; else if (r.j.error === "ratelimited") { p5.replies.ratelimited++; p5.replies.retry_after.push(r.retryAfter); } else p5.errors.push(r.j.error);
}
log("P5", p5);
log("SUMMARY", { run });
