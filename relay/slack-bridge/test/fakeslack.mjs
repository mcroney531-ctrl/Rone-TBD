// Minimal fake Slack Web API for bridge tests: chat.postMessage, conversations.history/replies,
// auth.test, with one-shot fault injection for the next post.
import http from "node:http";
export function fakeSlack(port) {
  const msgs = []; let n = 0; const faults = []; let server;
  const ts = () => `1700000000.${String(++n).padStart(6, "0")}`;
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  function handler(req, res) {
    const u = new URL(req.url, "http://x"); const m = u.pathname.replace(/^\/api\//, "").replace(/^\//, "");
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", async () => {
      const q = Object.fromEntries(u.searchParams); const b = raw ? JSON.parse(raw) : {};
      if (m === "auth.test") return json(res, 200, { ok: true, user: "fake_bot", team: "Fake" });
      if (m === "chat.postMessage") {
        const f = faults.shift();
        if (f === "429") return json(res, 429, { ok: false, error: "ratelimited" }, { "retry-after": "1" });
        if (f === "invalid_auth") return json(res, 200, { ok: false, error: "invalid_auth" });
        if (f === "hang-noaccept") { await new Promise((r) => setTimeout(r, 4000)); return json(res, 200, { ok: false, error: "late" }); }
        const rec = { ts: ts(), thread_ts: b.thread_ts ?? null, text: b.text, metadata: b.metadata, unfurl_links: b.unfurl_links };
        msgs.push(rec);
        if (f === "hang-accept") { await new Promise((r) => setTimeout(r, 4000)); }
        return json(res, 200, { ok: true, ts: rec.ts, message: rec });
      }
      if (m === "conversations.history") {
        const top = msgs.filter((x) => !x.thread_ts).slice().reverse().map((x) => ({ ...x, reply_count: msgs.filter((y) => y.thread_ts === x.ts).length }));
        const off = Number(q.cursor || 0), lim = Number(q.limit || 100), page = top.slice(off, off + lim);
        return json(res, 200, { ok: true, messages: page, has_more: off + lim < top.length, response_metadata: { next_cursor: off + lim < top.length ? String(off + lim) : "" } });
      }
      if (m === "conversations.replies") {
        const parent = msgs.find((x) => x.ts === q.ts); if (!parent) return json(res, 200, { ok: false, error: "thread_not_found" });
        const all = [parent, ...msgs.filter((x) => x.thread_ts === q.ts)];
        const off = Number(q.cursor || 0), lim = Number(q.limit || 100), page = all.slice(off, off + lim);
        return json(res, 200, { ok: true, messages: page, has_more: off + lim < all.length, response_metadata: { next_cursor: off + lim < all.length ? String(off + lim) : "" } });
      }
      json(res, 404, { ok: false, error: "unknown_method" });
    });
  }
  return {
    msgs, faults,
    start: () => new Promise((r) => { server = http.createServer(handler); server.listen(port, r); }),
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
