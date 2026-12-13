// Outbound-only Slack client: chat.postMessage, conversations.history, conversations.replies.
// The bot has chat:write + groups:history and no inbound surfaces (no events, commands, interactivity).
const FATAL = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired",
  "missing_scope", "channel_not_found", "not_in_channel", "is_archived", "restricted_action", "no_permission"]);

const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export function slackClient({ token, channel, base = "https://slack.com/api", timeoutMs = 10000 }) {
  async function call(method, body, get = false) {
    const url = `${base}/${method}` + (get ? "?" + new URLSearchParams(body) : "");
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, get ? { headers: { authorization: `Bearer ${token}` }, signal: ac.signal }
        : { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body), signal: ac.signal });
      const retryAfter = Number(res.headers.get("retry-after") || 0);
      if (res.status === 429) return { status: 429, retryAfter: retryAfter || 1, j: { ok: false, error: "ratelimited" } };
      const j = await res.json().catch(() => null);
      return { status: res.status, retryAfter, j };
    } finally { clearTimeout(t); }
  }

  /** ok | retry (definitely not accepted) | reject (definitely not accepted; blocks) | unknown (may have been accepted). */
  async function post({ text, thread_ts, meta }) {
    let r;
    try { r = await call("chat.postMessage", { channel, text, ...(thread_ts ? { thread_ts } : {}), unfurl_links: false, unfurl_media: false, metadata: meta }); }
    catch (e) {
      // Connection never established: the request was not sent, so retrying cannot duplicate.
      const code = e.cause?.code ?? e.code;
      if (NOT_SENT.has(code)) return { kind: "retry", after: 5, detail: `transport: ${code}` };
      return { kind: "unknown", detail: `transport: ${e.name === "AbortError" ? "timeout" : (code ?? e.message)}` };
    }
    if (r.status === 429 || r.j?.error === "ratelimited") return { kind: "retry", after: r.retryAfter || 1 };
    if (r.status >= 500 || !r.j) return { kind: "unknown", detail: `http ${r.status}` };
    if (r.j.ok) return { kind: "ok", ts: r.j.ts };
    return { kind: "reject", error: r.j.error, fatal: FATAL.has(r.j.error) };
  }

  /** One bounded lookup for a post carrying metadata key `key`. Returns ts, or null if not found. Throws if Slack can't be read. */
  async function lookup(key, thread_ts) {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const r = thread_ts
        ? await call("conversations.replies", { channel, ts: thread_ts, include_all_metadata: "true", limit: "200", ...(cursor ? { cursor } : {}) }, true)
        : await call("conversations.history", { channel, include_all_metadata: "true", limit: "200", ...(cursor ? { cursor } : {}) }, true);
      if (!r.j?.ok) throw new Error(`lookup failed: ${r.status} ${r.j?.error ?? ""}`);
      const hit = r.j.messages.find((m) => m.metadata?.event_payload?.key === key);
      if (hit) return hit.ts;
      cursor = r.j.response_metadata?.next_cursor || undefined;
      if (!cursor) return null;
    }
    return null;
  }

  /** Every relay_output key in the channel (top level + thread replies) with its count. */
  async function scanKeys() {
    const counts = new Map(); const roots = [];
    const add = (m) => { const k = m.metadata?.event_type === "relay_output" ? m.metadata.event_payload?.key : null; if (k) counts.set(k, (counts.get(k) ?? 0) + 1); };
    let cursor;
    for (let page = 0; page < 200; page++) {
      const r = await call("conversations.history", { channel, include_all_metadata: "true", limit: "200", ...(cursor ? { cursor } : {}) }, true);
      if (!r.j?.ok) throw new Error(`history: ${r.status} ${r.j?.error ?? ""}`);
      for (const m of r.j.messages) { add(m); if (m.reply_count) roots.push(m.ts); }
      cursor = r.j.response_metadata?.next_cursor || undefined; if (!cursor) break;
    }
    for (const ts of roots) {
      let c;
      for (let page = 0; page < 200; page++) {
        const r = await call("conversations.replies", { channel, ts, include_all_metadata: "true", limit: "200", ...(c ? { cursor: c } : {}) }, true);
        if (!r.j?.ok) throw new Error(`replies: ${r.status} ${r.j?.error ?? ""}`);
        for (const m of r.j.messages) if (m.ts !== ts) add(m);
        c = r.j.response_metadata?.next_cursor || undefined; if (!c) break;
      }
    }
    return counts;
  }

  /** Operator alert in the channel (outbound only). Returns true if Slack accepted it. */
  async function alert(text) {
    try { const r = await call("chat.postMessage", { channel, text, unfurl_links: false, unfurl_media: false, metadata: { event_type: "relay_bridge_alert", event_payload: { at: new Date().toISOString() } } }); return !!r.j?.ok; }
    catch { return false; }
  }

  async function authTest() { const r = await call("auth.test", {}); return r.j; }
  return { post, lookup, scanKeys, alert, authTest };
}
