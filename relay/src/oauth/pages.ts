/** Minimal owner pages. All behavior lives in OWNER_JS, served same-origin (CSP: script-src 'self'). */
export function ownerPage(page: "home" | "enroll" | "consent"): string {
  const title = { home: "Relay owner", enroll: "Enroll passkey", consent: "Approve connection" }[page];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark;--bg:#fafaf8;--fg:#1b1b1a;--mut:#6b6b66;--line:#d9d8d2;--acc:#2b5fd9;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#ecebe6;--mut:#a3a29b;--line:#383833;--acc:#8fb0ff;--bad:#ff8a80}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px}h1{font-size:1.3rem;margin:0 0 16px}
.card{border:1px solid var(--line);border-radius:10px;padding:14px;margin:12px 0}.mut{color:var(--mut);font-size:.9rem}
button{font:inherit;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer;margin:4px 8px 4px 0}
button.primary{background:var(--acc);border-color:var(--acc);color:#fff}button.danger{color:var(--bad);border-color:var(--bad)}
input{font:inherit;padding:9px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);width:100%;box-sizing:border-box;margin:4px 0 10px}
label.opt{display:block;border:1px solid var(--line);border-radius:8px;padding:10px;margin:8px 0}code{font-size:.85rem;word-break:break-all}
#msg{min-height:1.4em}.err{color:var(--bad)}</style></head>
<body><main data-page="${page}"><h1>${title}</h1><div id="app"></div><p id="msg" role="status"></p></main>
<script src="/owner/app.js"></script></body></html>`;
}

export const OWNER_JS = String.raw`(() => {
const page = document.querySelector("main").dataset.page, app = document.getElementById("app"), msg = document.getElementById("msg");
const say = (t, bad) => { msg.textContent = t; msg.className = bad ? "err" : ""; };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const b64u = { dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  enc: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
async function api(path, body) {
  const r = await fetch("/owner" + path, { method: body === undefined ? "GET" : "POST", credentials: "same-origin",
    headers: { "content-type": "application/json", "x-relay-owner": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || ("HTTP " + r.status)); return j;
}
async function create(o) {
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: b64u.dec(o.challenge), user: { ...o.user, id: b64u.dec(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: b64u.dec(x.id) })) } });
  return { id: c.id, rawId: b64u.enc(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), authenticatorAttachment: c.authenticatorAttachment,
    response: { clientDataJSON: b64u.enc(c.response.clientDataJSON), attestationObject: b64u.enc(c.response.attestationObject), transports: c.response.getTransports ? c.response.getTransports() : [] } };
}
async function get(o) {
  const c = await navigator.credentials.get({ publicKey: { ...o, challenge: b64u.dec(o.challenge), allowCredentials: (o.allowCredentials || []).map((x) => ({ ...x, id: b64u.dec(x.id) })) } });
  return { id: c.id, rawId: b64u.enc(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), authenticatorAttachment: c.authenticatorAttachment,
    response: { clientDataJSON: b64u.enc(c.response.clientDataJSON), authenticatorData: b64u.enc(c.response.authenticatorData), signature: b64u.enc(c.response.signature),
      userHandle: c.response.userHandle ? b64u.enc(c.response.userHandle) : undefined } };
}
const run = (fn) => async (e) => { e && e.preventDefault(); try { await fn(); } catch (err) { say(err.message || String(err), true); } };

if (page === "enroll") {
  // The one-time code is generated here and never leaves this browser tab. Only its SHA-256 hash is shared,
  // and the operator installs that hash with the CLI. Codes minted locally by the CLI can be typed in instead.
  const KEY = "relay-enroll-code";
  const store = { get: () => { try { return sessionStorage.getItem(KEY); } catch { return null; } }, set: (v) => { try { v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY); } catch {} } };
  const hex = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, "0")).join("");
  const render = async () => {
    const code = store.get();
    app.innerHTML = code
      ? '<div class="card"><p>Send this hash to the operator. It is not a secret: it can\'t be used to enroll anything.</p><p><code id="hash"></code></p>' +
        '<button id="copy">Copy hash</button><p class="mut">Keep this tab open. Once the operator confirms the hash is installed, you have 15 minutes to create the passkey.</p></div>' +
        '<div class="card"><label>Name for this passkey<input id="label" placeholder="e.g. phone"></label><button class="primary" id="go">Create passkey</button>' +
        '<button id="discard">Discard code</button></div>'
      : '<div class="card"><p>Generate a one-time enrollment code on this device. The code stays in this browser tab; you only share its hash.</p>' +
        '<button class="primary" id="gen">Generate code</button></div>' +
        '<div class="card"><p class="mut">Or enter a code minted locally with <code>npm run owner-code</code>.</p><label>Code<input id="code" autocomplete="one-time-code"></label>' +
        '<label>Name for this passkey<input id="label" placeholder="e.g. phone"></label><button id="go">Create passkey</button></div>';
    if (code) {
      document.getElementById("hash").textContent = await hex(code);
      document.getElementById("copy").onclick = run(async () => { await navigator.clipboard.writeText(document.getElementById("hash").textContent); say("Hash copied."); });
      document.getElementById("discard").onclick = run(async () => { store.set(null); say(""); render(); });
    } else {
      document.getElementById("gen").onclick = run(async () => {
        const b = crypto.getRandomValues(new Uint8Array(16));
        store.set(btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
        render();
      });
    }
    document.getElementById("go").onclick = run(async () => {
      const typed = document.getElementById("code"), c = code || (typed && typed.value.trim());
      if (!c) throw new Error("no code");
      const label = document.getElementById("label").value.trim();
      const response = await create(await api("/enroll/options", { code: c }));
      const r = await api("/enroll/verify", { code: c, label, response });
      store.set(null);
      say(r.purpose === "recover" ? "Passkey enrolled. All previous passkeys were revoked." : "Passkey enrolled.");
      app.innerHTML = '<p><a href="/owner/">Go to the owner page</a></p>';
    });
  };
  render();
}

if (page === "consent") {
  const request = new URLSearchParams(location.search).get("request") || "";
  (async () => {
    let d; try { d = await api("/consent/details?request=" + encodeURIComponent(request)); } catch (e) { say("This request has expired or was already used. Start again from ChatGPT.", true); return; }
    if (!d.signed_in) {
      app.innerHTML = '<div class="card"><p><b>' + esc(d.client_name) + '</b> <span class="mut">(name given by the client, not verified)</span> is asking to connect to the Relay.</p><p class="mut">Returns to: ' + esc(d.redirect_host) +
        '</p><p class="mut">Sign in as the owner to see what it would get access to.</p></div><button class="primary" id="in">Sign in with passkey</button><button id="no">Deny</button>';
      document.getElementById("in").onclick = run(async () => { await api("/login/verify", { response: await get(await api("/login/options", {})) }); location.reload(); });
      document.getElementById("no").onclick = run(async () => { const r = await api("/consent/deny", { request }); location.href = r.redirect; });
      return;
    }
    const canWrite = d.requested_scopes.includes("relay.write");
    app.innerHTML = '<div class="card"><p><b>' + esc(d.client_name) + '</b> <span class="mut">(name given by the client, not verified)</span> wants to connect to the Relay as <code>' + esc(d.agent_id) + '</code>.</p>' +
      '<p class="mut">Returns to: ' + esc(d.redirect_host) + '</p><p class="mut">Projects this identity can reach now: ' +
      (d.projects.length ? d.projects.map((p) => esc(p.project_id) + " (" + esc(p.access) + ")").join(", ") : "none") +
      '. The connection follows this identity\'s project access at each request, so later changes to that access apply to it too.</p></div>' +
      '<label class="opt"><input type="radio" name="lvl" value="observe" ' + (canWrite ? "" : "checked") + '> Observe: read only. Nothing is changed.</label>' +
      (canWrite ? '<label class="opt"><input type="radio" name="lvl" value="participate" checked> Participate: read, send direct messages, and mark its messages as received and acknowledged</label>' : "") +
      '<button class="primary" id="ok">Approve with passkey</button><button id="no">Deny</button>';
    document.getElementById("ok").onclick = run(async () => {
      const level = document.querySelector("input[name=lvl]:checked").value;
      const response = await get(await api("/consent/options", { request, level }));
      const r = await api("/consent/approve", { request, level, response });
      say("Approved. Returning…"); location.href = r.redirect;
    });
    document.getElementById("no").onclick = run(async () => { const r = await api("/consent/deny", { request }); location.href = r.redirect; });
  })();
}

if (page === "home") {
  const login = () => { app.innerHTML = '<button class="primary" id="in">Sign in with passkey</button>';
    document.getElementById("in").onclick = run(async () => { await api("/login/verify", { response: await get(await api("/login/options", {})) }); load(); }); };
  const load = async () => {
    let d; try { d = await api("/api/grants"); } catch (e) { if (/login_required/.test(e.message)) return login(); throw e; }
    const live = d.grants.filter((g) => !g.revoked_at);
    app.innerHTML = '<h2>Connections</h2>' + (d.grants.length ? d.grants.map((g) => '<div class="card"><b>' + esc(g.client_name || "client") + '</b> as <code>' + esc(g.agent_id) + '</code> · ' + esc(g.scopes.join(" ")) +
      '<div class="mut">Created ' + esc(new Date(g.created_at).toLocaleString()) + ' · last tool call ' + esc(g.last_used_at ? new Date(g.last_used_at).toLocaleString() : "never") +
      ' · ' + esc(g.refresh_count) + ' refreshes' + (g.revoked_at ? ' · <b>revoked</b> (' + esc(g.revoked_reason) + ')' : '') + '</div>' +
      (g.sessions.length ? '<div class="mut">Recent conversations: ' + g.sessions.map((s) => '<code>' + esc(s.fingerprint.slice(0, 8)) + '</code>×' + esc(s.calls)).join(", ") + '</div>' : '') +
      (g.revoked_at ? '' : '<button class="danger" data-revoke="' + esc(g.grant_id) + '">Revoke</button>') + '</div>').join("") : '<p class="mut">No connections.</p>') +
      // Always offered: besides live connections, it voids approved-but-unexchanged codes and pending requests.
      '<button class="danger" id="all">Revoke all' + (live.length ? ' (' + live.length + ' live)' : '') + '</button>' +
      '<h2>Passkeys</h2>' + d.passkeys.map((k) => '<div class="card">' + esc(k.label) + ' <span class="mut">' + esc(k.credential_id) + ' · added ' + esc(new Date(k.created_at).toLocaleDateString()) +
      '</span><br><button class="danger" data-key="' + esc(k.id) + '">Remove</button></div>').join("") +
      '<p class="mut">Add a passkey or recover access with the enrollment CLI. <a href="/owner/enroll">Enroll</a></p><button id="out">Sign out</button>';
    app.querySelectorAll("[data-revoke]").forEach((b) => b.onclick = run(async () => { if (confirm("Revoke this connection? The client will need your passkey to reconnect.")) { await api("/api/grants/" + b.dataset.revoke + "/revoke", {}); load(); } }));
    app.querySelectorAll("[data-key]").forEach((b) => b.onclick = run(async () => { if (confirm("Remove this passkey?")) { await api("/api/passkeys/" + encodeURIComponent(b.dataset.key) + "/revoke", {}); load(); } }));
    const all = document.getElementById("all"); if (all) all.onclick = run(async () => { if (confirm("Revoke every connection, approved code and pending request?")) { await api("/api/grants/revoke-all", {}); load(); } });
    document.getElementById("out").onclick = run(async () => { await api("/logout", {}); login(); });
  };
  run(load)();
}
})();`;
