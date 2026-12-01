/**
 * OAuth front-door acceptance test. Runs the real server as a child process with
 * OAUTH_ENABLED=true against a throwaway database, drives passkey enrollment and
 * consent in Chromium with a virtual WebAuthn authenticator, and exercises every
 * token path over HTTP. It then repeats the simulated-OAuth R6 cases through the
 * real authentication path, and finishes by scanning the server's logs for secrets.
 *
 *   RELAY_OAUTH_TEST=1 DATABASE_URL=postgres://.../throwaway node test/oauthTest.mjs
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

if (process.env.RELAY_OAUTH_TEST !== "1" || !process.env.DATABASE_URL) {
  console.error("refusing to run: set RELAY_OAUTH_TEST=1 and a throwaway DATABASE_URL");
  process.exit(2);
}
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB = process.env.DATABASE_URL;
const PORT = 3970 + Math.floor(Math.random() * 20);
const BASE = `http://localhost:${PORT}`;
const RESOURCE = `${BASE}/mcp`;
const CB = `http://localhost:${PORT + 100}/cb`;
const run = randomBytes(3).toString("hex");
const GPT = `oa-gpt-${run}`, A = `oa-claude-${run}`, P = `oa-allowed-${run}`, PO = `oa-observe-${run}`, Q = `oa-forbidden-${run}`, Z = `oa-nonexistent-${run}`;
const db = new pg.Pool({ connectionString: DB });
const secrets = new Set();          // every secret value the test sees; none may appear in server logs
const keep = (v) => { if (v && String(v).length >= 12) secrets.add(String(v)); return v; };

let failures = 0;
function check(cond, label, detail) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 200) : ""}`);
  if (!cond) failures += 1;
}
setTimeout(() => { console.log("FAIL watchdog: suite exceeded 240 s"); process.exit(1); }, 240_000).unref();

// ---------- server ----------
let serverLog = "";
const children = new Set();
process.on("exit", () => { for (const c of children) try { c.kill(); } catch {} });
function startServer(extraEnv = {}, port = PORT) {
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATABASE_URL: DB, OAUTH_ENABLED: "true", OAUTH_BASE_URL: `http://localhost:${port}`, OAUTH_AGENT_ID: GPT,
      OAUTH_ALLOW_LOOPBACK_REDIRECTS: "1", OAUTH_FINGERPRINT_KEY: "test-fingerprint-key-0123456789abcdef", OAUTH_OWNER_RATE_LIMIT: "5000",
      RELAY_ENVIRONMENT: "test", STAGING_FAULT_DROP_SEND_RESPONSES: "1", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  const done = new Promise((resolve) => child.on("exit", (code, signal) => { serverLog += `\n[server pid ${child.pid} exited code=${code} signal=${signal}]\n`; resolve(code); }));
  child.stdout.on("data", (d) => (serverLog += d));
  child.stderr.on("data", (d) => (serverLog += d));
  return { child, done, ready: waitFor(`http://localhost:${port}/healthz`, done) };
}
async function waitFor(url, exited) {
  for (let i = 0; i < 100; i++) {
    const gone = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);
    if (gone) return false;
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
  }
  return false;
}

// ---------- HTTP helpers ----------
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
async function token(body) {
  const r = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(body) });
  const j = await r.json().catch(() => ({}));
  keep(j.access_token); keep(j.refresh_token);
  return { status: r.status, ...j };
}
async function mcpRaw(accessToken, method, params, headers = {}) {
  const r = await fetch(RESOURCE, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text.includes("data:") ? text.split("data:").pop() : text); } catch { body = text; }
  return { status: r.status, www: r.headers.get("www-authenticate"), body };
}
async function tool(accessToken, name, args, headers) {
  const r = await mcpRaw(accessToken, "tools/call", { name, arguments: args }, headers);
  if (r.status !== 200) return { http: r.status, www: r.www, error: r.body?.error };
  const res = r.body?.result;
  if (!res || !Array.isArray(res.content) || !res.content.length) return { http: 200, error: "no_mcp_result" }; // never count a malformed or empty 200 as success
  const parsed = JSON.parse(res.content[0]?.text ?? "{}");
  return res?.isError ? { http: 200, error: parsed.error } : { http: 200, ok: true, data: parsed };
}
// True once `count` backends in this test database are waiting for the issuance lock
// specifically, each blocked by the given holder. An unrelated advisory-lock waiter
// (another database, another key, another blocker) doesn't count.
async function waitForLockWaiter(holderPid, count = 1) {
  for (let i = 0; i < 200; i++) {
    const n = (await db.query(
      `select count(*)::int n from pg_locks l
        where l.locktype = 'advisory' and not l.granted
          and l.database = (select oid from pg_database where datname = current_database())
          and l.objid::text::bigint = (hashtext('agent_relay.oauth_issuance')::bigint & 4294967295)
          and $1 = any(pg_blocking_pids(l.pid))`, [holderPid])).rows[0].n;
    if (n >= count) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
async function holdIssuanceLock() {
  const { ISSUANCE_LOCK } = await import(path.join(ROOT, "dist/oauth/provider.js"));
  const c = await db.connect();
  await c.query("begin"); await c.query(ISSUANCE_LOCK);
  const pid = (await c.query("select pg_backend_pid() pid")).rows[0].pid;
  return { c, pid };
}
const pkce = () => { const verifier = keep(randomBytes(32).toString("base64url")); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };

// ---------- browser with a virtual passkey ----------
let browser, context, page, cdp, authenticatorId;
async function newAuthenticator() {
  const r = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return r.authenticatorId;
}
// A real callback server: Playwright's route interception doesn't see 302 redirect hops.
let callbackWaiter = null;
const callbackServer = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" }); res.end("callback");
  // Only the registered callback path counts (a browser also asks for /favicon.ico etc.).
  if (new URL(req.url, "http://x").pathname !== "/cb") return;
  if (callbackWaiter) { const w = callbackWaiter; callbackWaiter = null; w(`http://localhost:${PORT + 100}${req.url}`); }
});
async function captureCallback(action) {
  const got = new Promise((resolve) => (callbackWaiter = resolve));
  await action();
  const raw = await Promise.race([got, new Promise((r) => setTimeout(() => r(null), 15000))]);
  if (!raw) { callbackWaiter = null; const m = await page.textContent("#msg").catch(() => "?"); throw new Error(`no callback within 15 s; page=${page.url()} msg=${m}`); }
  const url = new URL(raw);
  await page.waitForURL((u) => u.pathname === "/cb", { timeout: 5000 }).catch(() => {});
  keep(url.searchParams.get("code"));
  return url;
}
async function authorize(client, { scope = "relay.read relay.write", level = "participate", resource = RESOURCE, state = "st-" + run } = {}) {
  const { verifier, challenge } = pkce();
  const u = new URL(`${BASE}/authorize`);
  Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope, state, resource })
    .forEach(([k, v]) => v !== undefined && u.searchParams.set(k, v));
  const cb = await captureCallback(async () => {
    await page.goto(u.href);
    if (!page.url().includes("/owner/consent")) return; // error redirect straight back to the client
    keep(new URL(page.url()).searchParams.get("request"));
    await page.waitForSelector("#ok, #in");
    if (await page.isVisible("#in")) { await page.click("#in"); await page.waitForSelector("#ok"); }
    await page.check(`input[value=${level}]`);
    await page.click("#ok");
  });
  return { code: cb.searchParams.get("code"), error: cb.searchParams.get("error"), state: cb.searchParams.get("state"), verifier };
}
async function login(client) {
  const a = await authorize(client);
  const t = await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: client.client_id, redirect_uri: CB, resource: RESOURCE });
  return t;
}

async function main() {
  // ---------- seed ----------
  await db.query(`insert into agents (agent_id, display_name, kind, scope) values ($1, $1, 'gpt', 'restricted')`, [GPT]);
  await db.query(`insert into agents (agent_id, display_name, kind) values ($1, $1, 'claude')`, [A]);
  await db.query(`insert into agents (agent_id, display_name, kind, scope) values ($1, $1, 'gpt', 'restricted')`, [GPT + "-other"]);
  const bearerA = keep(randomBytes(32).toString("base64url"));
  await db.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, 'oauth-test')`, [A, createHash("sha256").update(bearerA).digest("hex")]);
  for (const p of [P, PO, Q]) { await db.query(`insert into projects (project_id) values ($1)`, [p]); await db.query(`insert into project_state (project_id) values ($1)`, [p]); }
  await db.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, 'participate', 't'), ($1, $3, 'observe', 't')`, [GPT, P, PO]);

  // ---------- startup refusals (fail closed) ----------
  await db.query(`update agents set scope = 'all' where agent_id = $1`, [GPT]);
  const bad1 = startServer({}, PORT + 1);
  check((await bad1.done) !== 0 && /must be scope=restricted/.test(serverLog), "startup refuses OAuth for an unrestricted agent");
  await db.query(`update agents set scope = 'restricted' where agent_id = $1`, [GPT]);
  const bad2 = startServer({ OAUTH_AGENT_ID: "nobody-" + run }, PORT + 2);
  check((await bad2.done) !== 0 && /does not exist/.test(serverLog), "startup refuses OAuth for a missing agent");
  const bad3 = startServer({ OAUTH_FINGERPRINT_KEY: "" }, PORT + 3);
  check((await bad3.done) !== 0, "startup refuses OAuth without a fingerprint key");

  const srv = startServer();
  check(await srv.ready, "server starts with OAuth enabled");

  // ---------- discovery ----------
  const anon = await mcpRaw(undefined, "tools/list", {});
  check(anon.status === 401 && /resource_metadata=".*oauth-protected-resource\/mcp"/.test(anon.www ?? ""), "401 without a token points at resource metadata", anon.www);
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  check(prm.resource === RESOURCE && asm.code_challenge_methods_supported?.includes("S256") && !!asm.registration_endpoint, "metadata: resource, S256 PKCE, dynamic registration", { resource: prm.resource });
  check(JSON.stringify(asm.scopes_supported) === JSON.stringify(["relay.read", "relay.write"]), "metadata advertises exactly relay.read and relay.write");

  // ---------- dynamic client registration ----------
  const register = async (meta) => { const r = await fetch(`${BASE}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(meta) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const client = await register({ client_name: "ChatGPT-test", redirect_uris: [CB], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  check(client.status === 201 && !client.client_secret, "DCR: public client registered, no secret issued", { status: client.status });
  check((await register({ client_name: "x", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" })).status === 400, "DCR: redirect to a non-allowlisted host refused (400)");
  check((await register({ client_name: "x", redirect_uris: ["http://evil.example/cb"], token_endpoint_auth_method: "none" })).status === 400, "DCR: plain-http non-loopback redirect refused (400)");
  check((await register({ client_name: "x", redirect_uris: [CB], token_endpoint_auth_method: "client_secret_basic" })).status === 400, "DCR: confidential client refused (400)");
  {
    // Production configures an exact list (OAUTH_REDIRECT_URIS). The transport rule still applies to every entry.
    const { isAllowedRedirect } = await import(path.join(ROOT, "dist/oauth/provider.js"));
    const exact = { redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect", "http://evil.example/cb", "http://localhost:9/cb"], redirectHosts: ["chatgpt.com"], allowLoopbackRedirects: false };
    check(isAllowedRedirect(exact, "https://chatgpt.com/connector_platform_oauth_redirect") === true, "exact list: a listed https URI is accepted");
    check(isAllowedRedirect(exact, "https://chatgpt.com/other") === false, "exact list: another path on an allowed host is refused");
    check(isAllowedRedirect(exact, "http://evil.example/cb") === false, "exact list: a plain-http URI is refused even when listed");
    check(isAllowedRedirect(exact, "http://localhost:9/cb") === false, "exact list: a listed loopback URI is refused unless loopback is allowed");
    check(isAllowedRedirect({ ...exact, allowLoopbackRedirects: true }, "http://localhost:9/cb") === true && isAllowedRedirect({ ...exact, allowLoopbackRedirects: true }, "http://localhost:9/other") === false,
      "exact list with loopback allowed: only the listed loopback URI is accepted");
  }

  // ---------- browser ----------
  await new Promise((r) => callbackServer.listen(PORT + 100, r));
  browser = await chromium.launch();
  context = await browser.newContext();
  page = await context.newPage();
  cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");

  // No passkey yet: consent cannot be approved by anyone.
  {
    const { challenge } = pkce();
    const u = `${BASE}/authorize?` + form({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope: "relay.read", state: "s" });
    await page.goto(u);
    const req = keep(new URL(page.url()).searchParams.get("request"));
    const lo = await fetch(`${BASE}/owner/login/options`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check(lo.status === 409, "before enrollment, nobody can sign in, so nobody can approve (no passkey enrolled)", lo.status);
    const det = await (await fetch(`${BASE}/owner/consent/details?request=${encodeURIComponent(req)}`)).json();
    check(det.signed_in === false && !("projects" in det) && !("agent_id" in det) && !JSON.stringify(det).includes(P) && !JSON.stringify(det).includes(GPT),
      "consent details before owner sign-in show no identity or project names", det);
  }

  // ---------- enrollment ----------
  const cli = (args, env = {}) => new Promise((resolve) => { let o = ""; const c = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB, ...env } });
    c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); c.on("exit", (code) => resolve({ code, out: o })); });
  const sha = (v) => createHash("sha256").update(v).digest("hex");
  // Codes are generated where the owner is and only their hash is installed, as in production use.
  const mint = async (purpose) => { const code = keep(randomBytes(16).toString("base64url")); const r = await cli(["dist/scripts/ownerCode.js", purpose, "--hash", sha(code)]); if (r.code !== 0) throw new Error(r.out); return code; };
  {
    const r = await cli(["dist/scripts/ownerCode.js", "enroll"], { RAILWAY_ENVIRONMENT: "staging" });
    check(r.code !== 0 && !/code \(valid/.test(r.out), "on Railway, the CLI refuses to print a plaintext enrollment code", r.code);
    const bad = await cli(["dist/scripts/ownerCode.js", "enroll", "--hash", "nothex"]);
    check(bad.code !== 0, "CLI rejects a malformed hash");
  }
  // Concurrent use of one code: two valid registrations race; exactly one may win.
  {
    const temp = await newAuthenticator();
    const raceCode = await mint("enroll");
    const results = (await page.goto(`${BASE}/owner/enroll`), await page.evaluate(async (code) => {
      const b64u = { dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)), enc: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
      const post = (p, b) => fetch("/owner" + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      const make = async () => { const o = await (await post("/enroll/options", { code })).json();
        const c = await navigator.credentials.create({ publicKey: { ...o, challenge: b64u.dec(o.challenge), user: { ...o.user, id: b64u.dec(o.user.id) }, excludeCredentials: [] } });
        return { id: c.id, rawId: b64u.enc(c.rawId), type: c.type, clientExtensionResults: {}, response: { clientDataJSON: b64u.enc(c.response.clientDataJSON), attestationObject: b64u.enc(c.response.attestationObject), transports: [] } }; };
      const r1 = await make(), r2 = await make();
      const [a, b] = await Promise.all([post("/enroll/verify", { code, label: "race-a", response: r1 }), post("/enroll/verify", { code, label: "race-b", response: r2 })]);
      return [a.status, b.status];
    }, raceCode));
    check(results.filter((s) => s === 200).length === 1, "concurrent use of one enrollment code: exactly one succeeds", results);
    // Its own authenticator: one resident passkey per user handle, so these two would overwrite each other.
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: temp });
  }
  authenticatorId = await newAuthenticator();
  await page.goto(`${BASE}/owner/enroll`);
  await page.click("#gen");
  await page.waitForSelector("#hash");
  await page.waitForFunction(() => /^[0-9a-f]{64}$/.test(document.getElementById("hash").textContent));
  const shownHash = await page.textContent("#hash");
  const enrollCode = keep(await page.evaluate(() => sessionStorage.getItem("relay-enroll-code")));
  check(shownHash === sha(enrollCode), "enroll page generates the code locally and shows only its SHA-256");
  const installed = await cli(["dist/scripts/ownerCode.js", "enroll", "--hash", shownHash]);
  check(installed.code === 0 && !installed.out.includes(enrollCode), "CLI installs the hash; the plaintext never reaches it", installed.code);
  await page.fill("#label", "virtual-1"); await page.click("#go");
  await page.waitForFunction(() => /enrolled/i.test(document.getElementById("msg").textContent), null, { timeout: 10000 }).catch(() => {});
  check(/Passkey enrolled/.test(await page.textContent("#msg")), "passkey enrolled with the one-time code");
  const reuse = await page.evaluate(async (code) => (await fetch("/owner/enroll/options", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).status, enrollCode);
  check(reuse === 403, "enrollment code is single-use", reuse);
  const expired = await mint("enroll");
  await db.query(`update owner_enrollment_codes set expires_at = now() - interval '1 second' where code_hash = $1`, [createHash("sha256").update(expired).digest("hex")]);
  const expiredStatus = await page.evaluate(async (code) => (await fetch("/owner/enroll/options", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).status, expired);
  check(expiredStatus === 403, "expired enrollment code refused", expiredStatus);


  // ---------- owner sign-in ----------
  await page.goto(`${BASE}/owner/`);
  await page.click("#in");
  await page.waitForSelector("text=Connections", { timeout: 10000 }).catch(() => {});
  check(await page.isVisible("text=Connections"), "owner signs in with a passkey");
  const sessionCookie = (await context.cookies()).find((c) => c.name === "relay_owner");
  keep(sessionCookie?.value);
  const OWNER = { "content-type": "application/json", "x-relay-owner": "1", cookie: `relay_owner=${sessionCookie?.value}` };

  // ---------- consent cannot be forged or replayed ----------
  {
    const { challenge } = pkce();
    await page.goto(`${BASE}/authorize?` + form({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope: "relay.read relay.write", state: "forge" }));
    const req = keep(new URL(page.url()).searchParams.get("request"));
    const fake = { id: "AAAA", rawId: "AAAA", type: "public-key", response: { clientDataJSON: Buffer.from(JSON.stringify({ challenge: "made-up", type: "webauthn.get", origin: BASE })).toString("base64url"), authenticatorData: "AAAA", signature: "AAAA" }, clientExtensionResults: {} };
    const forged = await fetch(`${BASE}/owner/consent/approve`, { method: "POST", headers: { "content-type": "application/json", "x-relay-owner": "1" }, body: JSON.stringify({ request: req, level: "participate", response: fake }) });
    check(forged.status === 401, "consent submission without an owner session refused", forged.status);
    const noSessOpts = await fetch(`${BASE}/owner/consent/options`, { method: "POST", headers: { "content-type": "application/json", "x-relay-owner": "1" }, body: JSON.stringify({ request: req, level: "participate" }) });
    check(noSessOpts.status === 401, "a consent challenge can't even be requested without an owner session", noSessOpts.status);
    const detIn = await (await fetch(`${BASE}/owner/consent/details?request=${encodeURIComponent(req)}`, { headers: OWNER })).json();
    check(detIn.signed_in === true && detIn.agent_id === GPT && detIn.projects.some((x) => x.project_id === P), "signed-in owner sees the identity and projects before approving");
    const noResp = await fetch(`${BASE}/owner/consent/approve`, { method: "POST", headers: OWNER, body: JSON.stringify({ request: req, level: "participate" }) });
    check(noResp.status === 400, "consent without any passkey response refused, even with a session", noResp.status);
    // A stolen owner session alone isn't enough: with a genuine challenge, the assertion must still verify.
    for (const [label, useRealId] of [["unknown key", false], ["the owner's real credential ID, bad signature", true]]) {
      const o = await (await fetch(`${BASE}/owner/consent/options`, { method: "POST", headers: OWNER, body: JSON.stringify({ request: req, level: "participate" }) })).json();
      const id = useRealId ? o.allowCredentials[0].id : "AAAA";
      const forgedReal = { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: o.challenge, origin: BASE, crossOrigin: false })).toString("base64url"),
        authenticatorData: Buffer.alloc(37, 1).toString("base64url"), signature: Buffer.alloc(64, 2).toString("base64url") } };
      const r = await fetch(`${BASE}/owner/consent/approve`, { method: "POST", headers: OWNER, body: JSON.stringify({ request: req, level: "participate", response: forgedReal }) });
      check(r.status === 403, `consent with a genuine challenge but a forged assertion (${label}) refused`, r.status);
    }
    const codes = await db.query(`select count(*)::int n from oauth_codes`);
    check(codes.rows[0].n === 0, "no authorization code exists after forged attempts", codes.rows[0]);

    // A real approval, captured, then replayed.
    let approveBody;
    page.on("request", (r) => { if (r.url().endsWith("/owner/consent/approve")) approveBody = r.postData(); });
    await page.goto(page.url().includes("/owner/consent") ? page.url() : `${BASE}/owner/consent?request=${encodeURIComponent(req)}`);
    await captureCallback(async () => { await page.waitForSelector("#ok"); await page.check("input[value=observe]"); await page.click("#ok"); });
    const replay = await fetch(`${BASE}/owner/consent/approve`, { method: "POST", headers: OWNER, body: approveBody });
    check(replay.status >= 400, "replayed consent approval refused", replay.status);
    // A challenge issued for observe can't approve participate.
    const { challenge: c2 } = pkce();
    await page.goto(`${BASE}/authorize?` + form({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: c2, code_challenge_method: "S256", scope: "relay.read relay.write", state: "swap" }));
    const req2 = new URL(page.url()).searchParams.get("request"); keep(req2);
    let swapped;
    await page.route(`${BASE}/owner/consent/approve`, async (route) => { const b = JSON.parse(route.request().postData()); b.level = "participate"; swapped = await route.fetch({ postData: JSON.stringify(b) }); route.fulfill({ response: swapped }); });
    await page.waitForSelector("#ok"); await page.check("input[value=observe]"); await page.click("#ok");
    await page.waitForTimeout(800);
    await page.unroute(`${BASE}/owner/consent/approve`);
    check(swapped && swapped.status() >= 400, "a passkey approval for observe can't be reused to grant participate", swapped?.status());
  }

  // ---------- authorization-time validation ----------
  const badScope = await authorize(client, { scope: "relay.read relay.admin" });
  check(badScope.error === "invalid_scope", "unknown scope refused at authorization", badScope.error);
  const badRes = await authorize(client, { resource: "https://evil.example/mcp" });
  check(badRes.error === "invalid_target", "foreign resource refused at authorization", badRes.error);

  // ---------- code exchange ----------
  const a1 = await authorize(client);
  check(!!a1.code && a1.state === "st-" + run, "approve with passkey returns a code and the state");
  const wrongVerifier = await token({ grant_type: "authorization_code", code: a1.code, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: CB });
  check(!!a1.code && wrongVerifier.status === 400 && wrongVerifier.error === "invalid_grant", "wrong PKCE verifier refused (invalid_grant, with a valid code)", { status: wrongVerifier.status, error: wrongVerifier.error });
  for (const [label, ru] of [["omitted", undefined], ["empty", ""], ["different", CB + "x"]]) {
    const r = await token({ grant_type: "authorization_code", code: a1.code, code_verifier: a1.verifier, client_id: client.client_id, redirect_uri: ru, resource: RESOURCE });
    check(r.status === 400 && r.error === "invalid_grant", `code exchange with redirect_uri ${label}: refused (invalid_grant)`, { status: r.status, error: r.error });
  }
  const wrongAud = await token({ grant_type: "authorization_code", code: a1.code, code_verifier: a1.verifier, client_id: client.client_id, redirect_uri: CB, resource: "https://evil.example/mcp" });
  check(wrongAud.status === 400 && wrongAud.error === "invalid_target", "token for a foreign resource refused", wrongAud.error);
  const t1 = await token({ grant_type: "authorization_code", code: a1.code, code_verifier: a1.verifier, client_id: client.client_id, redirect_uri: CB, resource: RESOURCE });
  check(t1.status === 200 && t1.access_token?.startsWith("rat_") && t1.scope === "relay.read relay.write" && t1.expires_in === 900, "code exchange issues 15-minute tokens with the consented scopes", { status: t1.status, scope: t1.scope });
  const grant1 = (await db.query(`select grant_id from oauth_grants order by created_at desc limit 1`)).rows[0].grant_id;

  // Code replay revokes what it produced.
  {
    const a = await authorize(client);
    const t = await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: client.client_id, redirect_uri: CB });
    const again = await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: client.client_id, redirect_uri: CB });
    check(t.status === 200 && again.status === 400, "authorization code is single-use");
    check((await tool(t.access_token, "whoami", {})).http === 401, "replaying a code revokes the grant it produced");
  }
  // Concurrent exchange of one code: exactly one winner.
  {
    const a = await authorize(client);
    const rs = await Promise.all(Array.from({ length: 5 }, () => token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: client.client_id, redirect_uri: CB })));
    check(rs.filter((r) => r.status === 200).length === 1, "5 concurrent exchanges of one code: exactly one wins", rs.map((r) => r.status));
  }

  // ---------- the real authentication path: identity and R6 ----------
  const AT = t1.access_token;
  const who = await tool(AT, "whoami", {});
  check(who.ok && who.data.agent_id === GPT && who.data.scope === "restricted", "OAuth token authenticates as the configured restricted agent", who.data);
  const bw = await tool(bearerA, "whoami", {});
  check(bw.ok && bw.data.agent_id === A, "bearer agents unchanged with OAuth enabled");
  const badBearer = await mcpRaw("not-a-token", "tools/list", {});
  check(badBearer.status === 401 && /invalid_token/.test(badBearer.www ?? ""), "bad bearer: 401 with invalid_token challenge");

  const mA = await tool(bearerA, "send_message", { project_id: P, to_agent_id: GPT, body: { t: "to gpt" }, idempotency_key: "a-" + run });
  const mQ = await tool(bearerA, "send_message", { project_id: Q, broadcast: true, body: { t: "q" }, idempotency_key: "q-" + run });
  const k = () => "k-" + randomBytes(6).toString("hex");

  // The simulated-OAuth cases from r6Test, now through real tokens.
  check((await tool(AT, "send_message", { project_id: P, to_agent_id: A, body: { t: "hi" }, idempotency_key: k() })).ok, "real path: read+write token = table level (participate) can send");
  // R6 review B2 through the real OAuth path: no global sequence numbers, project-local event cursor.
  {
    await tool(bearerA, "send_message", { project_id: Q, to_agent_id: A, body: { t: "noise" }, idempotency_key: k() });
    const sent = await tool(AT, "send_message", { project_id: P, to_agent_id: A, body: { t: "seq?" }, idempotency_key: k() });
    const thr = await tool(AT, "get_thread", { thread_id: mA.data.thread_id });
    check(sent.ok && sent.data.seq === undefined && thr.ok && thr.data.messages.every((m) => m.seq === undefined), "real path (R6 B2): GPT's message responses carry no global seq");
    const ev = await tool(AT, "list_events", { project_id: P });
    const seqs = (ev.data?.events ?? []).map((e) => e.seq);
    check(ev.ok && seqs.length > 0 && seqs.every((v, i) => v === i + 1), "real path (R6 B2): GPT's event cursor is project-local, 1..n with no gaps", seqs);
  }
  check((await tool(AT, "send_message", { project_id: Q, to_agent_id: A, body: { t: "x" }, idempotency_key: k() })).error === "not_found", "real path: write scope doesn't widen past the table (forbidden project -> not_found)");
  check((await tool(AT, "send_message", { project_id: PO, to_agent_id: A, body: { t: "x" }, idempotency_key: k() })).error === "tool_not_permitted", "real path: observe table level caps a write token");
  check((await tool(AT, "get_message", { message_id: mQ.data.message_id })).error === "not_found", "real path: forbidden message by ID -> not_found");
  check((await tool(AT, "send_message", { project_id: P, broadcast: true, body: { t: "x" }, idempotency_key: k() })).error === "tool_not_permitted", "real path: broadcast refused");
  check((await tool(AT, "get_project_state", { project_id: P })).error === "tool_not_permitted", "real path: get_project_state refused");
  check((await tool(AT, "update_project_state", { project_id: P, expected_version: 1, patch: { phase: "x" } })).error === "tool_not_permitted", "real path: update_project_state refused");
  check((await tool(AT, "publish_handoff", { project_id: P, objective: "x", idempotency_key: k() })).error === "tool_not_permitted", "real path: publish_handoff refused");
  check((await tool(AT, "resolve_thread", { thread_id: mA.data.thread_id })).error === "tool_not_permitted", "real path: resolve_thread refused");
  check((await tool(AT, "get_project_context", { project_id: Z })).error === "not_found", "real path: nonexistent project -> not_found");

  // Read-only grant.
  const tr = await (async () => { const a = await authorize(client, { level: "observe" }); return token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: client.client_id, redirect_uri: CB }); })();
  check(tr.scope === "relay.read", "observe consent issues relay.read only", tr.scope);
  const RO = tr.access_token;
  const roSend = await tool(RO, "send_message", { project_id: P, to_agent_id: A, body: { t: "x" }, idempotency_key: k() });
  check(roSend.http === 403 && /insufficient_scope/.test(roSend.www ?? ""), "real path: read-only token gets HTTP 403 insufficient_scope for send", { http: roSend.http });
  check((await tool(RO, "ack_message", { message_id: mA.data.message_id, state: "acknowledged" })).http === 403, "real path: read-only refuses ack (403)");
  check((await tool(RO, "get_inbox", {})).http === 403, "real path: read-only refuses get_inbox (403)");
  const rec0 = (await db.query(`select state, updated_at::text from message_receipts where message_id = $1 and agent_id = $2`, [mA.data.message_id, GPT])).rows[0];
  check((await tool(RO, "get_thread", { thread_id: mA.data.thread_id })).ok, "real path: read-only can read the allowed thread");
  const rec1 = (await db.query(`select state, updated_at::text from message_receipts where message_id = $1 and agent_id = $2`, [mA.data.message_id, GPT])).rows[0];
  check(JSON.stringify(rec0) === JSON.stringify(rec1), "real path: read-only read doesn't mark the receipt pulled");
  await tool(RO, "get_project_context", { project_id: Z + "-ro" });
  check((await db.query(`select 1 from projects where project_id = $1`, [Z + "-ro"])).rowCount === 0, "real path: read-only reads never create a project");
  // A batched JSON-RPC body can't smuggle a write past the scope check.
  const batch = await fetch(RESOURCE, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${RO}` },
    body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_message", arguments: { project_id: P, to_agent_id: A, body: { t: "x" }, idempotency_key: k() } } }]) });
  check(batch.status === 403, "batched request with a write is refused for a read-only token", batch.status);

  // Identity changes at runtime are honored on the next request.
  await db.query(`update agents set scope = 'all' where agent_id = $1`, [GPT]);
  check((await tool(AT, "whoami", {})).http === 401, "OAuth token refused if its agent stops being restricted (fails closed)");
  await db.query(`update agents set scope = 'restricted' where agent_id = $1`, [GPT]);
  await db.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [GPT, P]);
  check((await tool(AT, "get_thread", { thread_id: mA.data.thread_id })).error === "not_found", "R6 access removal applies to an existing OAuth grant on the next call");
  await db.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, 'participate', 't')`, [GPT, P]);

  // ---------- attribution, fingerprints, idle bookkeeping ----------
  const before = (await db.query(`select last_used_at::text, refresh_count from oauth_grants where grant_id = $1`, [grant1])).rows[0];
  const withHeader = await tool(AT, "send_message", { project_id: P, to_agent_id: A, body: { t: "fp" }, idempotency_key: k() }, { "x-openai-session": "conv-secret-abc-" + run });
  keep("conv-secret-abc-" + run);
  check(withHeader.ok, "write with x-openai-session succeeds");
  const fp = await db.query(`select fingerprint, calls from oauth_grant_sessions where grant_id = $1`, [grant1]);
  check(fp.rowCount === 1 && !fp.rows[0].fingerprint.includes("conv-secret"), "conversation recorded only as a keyed fingerprint", fp.rows[0]);
  const ev = await db.query(`select actor_agent_id from events where kind = 'message.sent' and payload->>'message_id' = $1`, [withHeader.data.message_id]);
  check(ev.rows[0]?.actor_agent_id === GPT, "GPT write audited as message.sent by the GPT agent");
  const after = (await db.query(`select last_used_at::text from oauth_grants where grant_id = $1`, [grant1])).rows[0];
  check(after.last_used_at && after.last_used_at !== before.last_used_at, "successful tool call updates last_used_at");
  const failed = await tool(AT, "send_message", { project_id: Q, to_agent_id: A, body: { t: "x" }, idempotency_key: k() });
  const afterFail = (await db.query(`select last_used_at::text from oauth_grants where grant_id = $1`, [grant1])).rows[0];
  check(failed.error === "not_found" && afterFail.last_used_at === after.last_used_at, "a failed tool call does not count as use");

  // ---------- refresh ----------
  const r1 = await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: client.client_id, resource: RESOURCE });
  check(r1.status === 200 && r1.refresh_token !== t1.refresh_token, "refresh rotates the refresh token");
  const afterRefresh = (await db.query(`select last_used_at::text, refresh_count from oauth_grants where grant_id = $1`, [grant1])).rows[0];
  check(afterRefresh.last_used_at === afterFail.last_used_at && afterRefresh.refresh_count === before.refresh_count + 1, "refresh counts on the grant but doesn't reset idle expiry");
  const narrowed = await token({ grant_type: "refresh_token", refresh_token: r1.refresh_token, client_id: client.client_id, scope: "relay.read" });
  check(narrowed.status === 200 && narrowed.scope === "relay.read", "refresh can narrow scopes", narrowed.scope);
  const widen = await token({ grant_type: "refresh_token", refresh_token: narrowed.refresh_token, client_id: client.client_id, scope: "relay.read relay.write" });
  check(widen.status === 400, "refresh can't widen scopes", widen.status);
  check((await tool(narrowed.access_token, "send_message", { project_id: P, to_agent_id: A, body: { t: "x" }, idempotency_key: k() })).http === 403, "narrowed token can't write");

  // Reuse of a rotated token (strict policy): the family dies.
  {
    const t = await login(client);
    const n = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id });
    const reuse = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id });
    check(n.status === 200 && reuse.status === 400, "reusing a rotated refresh token is refused");
    check((await tool(n.access_token, "whoami", {})).http === 401, "strict policy: reuse revokes the whole grant, including the newest tokens");
    const aud = await db.query(`select 1 from audit_log where kind = 'oauth.refresh_reuse_detected'`);
    check(aud.rowCount >= 1, "refresh reuse is audited");
    // A failing audit write must not keep a reused grant alive.
    await db.query(`create or replace function oa_fail_audit() returns trigger language plpgsql as $$ begin if new.kind = 'oauth.refresh_reuse_detected' then raise exception 'injected audit failure'; end if; return new; end $$`);
    await db.query(`create trigger oa_fail_audit before insert on audit_log for each row execute function oa_fail_audit()`);
    const ta = await login(client);
    const na = await token({ grant_type: "refresh_token", refresh_token: ta.refresh_token, client_id: client.client_id });
    const reuseA = await token({ grant_type: "refresh_token", refresh_token: ta.refresh_token, client_id: client.client_id });
    await db.query(`drop trigger oa_fail_audit on audit_log`); await db.query(`drop function oa_fail_audit()`);
    check(na.status === 200 && reuseA.status === 400 && (await tool(na.access_token, "whoami", {})).http === 401, "audit write failing: reuse still revokes the grant (newest token refused)", { reuse: reuseA.status });
    // Reuse detected long after rotation: rotated hashes are kept for the grant's lifetime.
    const t2 = await login(client);
    const n2 = await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: client.client_id });
    await db.query(`update oauth_refresh_tokens set rotated_at = now() - interval '29 days' where status = 'rotated'`);
    await db.query(`select 1`); // purge runs hourly; call it directly below
    const { purgeExpired } = await import(path.join(ROOT, "dist/oauth/provider.js"));
    await purgeExpired();
    const late = await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: client.client_id });
    check(late.status === 400 && (await tool(n2.access_token, "whoami", {})).http === 401, "reuse is still detected after cleanup runs (rotated hashes kept while the grant lives)");
  }

  // Concurrent refreshes of one token: record what strict does.
  let concurrentOutcome;
  {
    const t = await login(client);
    const rs = await Promise.all(Array.from({ length: 5 }, () => token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id })));
    const winners = rs.filter((r) => r.status === 200);
    const winnerAlive = winners.length ? (await tool(winners[0].access_token, "whoami", {})).ok === true : false;
    concurrentOutcome = { winners: winners.length, statuses: rs.map((r) => r.status), winner_token_usable_after: winnerAlive };
    check(winners.length === 1, "5 concurrent refreshes with one token: exactly one rotation succeeds", concurrentOutcome);
    check(!winnerAlive, "strict policy: concurrent duplicates count as reuse and end the grant (recorded for the policy decision)", concurrentOutcome);
  }

  // Refresh racing revocation: never leaves a usable token.
  {
    let leaks = 0;
    for (let i = 0; i < 10; i++) {
      const t = await login(client);
      const [ref] = await Promise.all([
        token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id }),
        fetch(`${BASE}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: t.refresh_token, client_id: client.client_id }) }),
      ]);
      const candidates = [t.access_token, ref.access_token].filter(Boolean);
      for (const c of candidates) if ((await tool(c, "whoami", {})).ok) leaks++;
      if (ref.refresh_token && (await token({ grant_type: "refresh_token", refresh_token: ref.refresh_token, client_id: client.client_id })).status === 200) leaks++;
    }
    check(leaks === 0, "10 refresh-vs-revoke races: no usable token survives", { leaks });
  }

  // ---------- idle expiry ----------
  {
    const t = await login(client);
    const g = (await db.query(`select grant_id from oauth_grants order by created_at desc limit 1`)).rows[0].grant_id;
    await db.query(`update oauth_grants set created_at = now() - interval '31 days', last_used_at = now() - interval '31 days' where grant_id = $1`, [g]);
    check((await tool(t.access_token, "whoami", {})).http === 401, "grant idle for 31 days: access token refused");
    check((await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id })).status === 400, "grant idle for 31 days: refresh refused");
    const r = (await db.query(`select revoked_reason from oauth_grants where grant_id = $1`, [g])).rows[0];
    check(r.revoked_reason === "idle_expired", "idle grant is revoked and marked idle_expired", r);
  }
  {
    // A grant that goes idle and is never presented again: completion can't revive it, and cleanup revokes it.
    const t = await login(client);
    const g = (await db.query(`select grant_id from oauth_grants order by created_at desc limit 1`)).rows[0].grant_id;
    await db.query(`update oauth_grants set created_at = now() - interval '31 days', last_used_at = now() - interval '31 days' where grant_id = $1`, [g]);
    const { touchGrant, purgeExpired } = await import(path.join(ROOT, "dist/oauth/provider.js"));
    const before = (await db.query(`select last_used_at from oauth_grants where grant_id = $1`, [g])).rows[0].last_used_at;
    await touchGrant(g);
    const after = (await db.query(`select last_used_at from oauth_grants where grant_id = $1`, [g])).rows[0].last_used_at;
    check(after.getTime() === before.getTime(), "touchGrant on an idle grant leaves it idle (a call finishing late can't revive it)");
    await purgeExpired();
    const r = (await db.query(`select revoked_reason, (select count(*)::int from oauth_refresh_tokens where grant_id = $1 and status = 'active') active_refresh, (select count(*)::int from oauth_access_tokens where grant_id = $1) access from oauth_grants where grant_id = $1`, [g])).rows[0];
    check(r.revoked_reason === "idle_expired" && r.active_refresh === 0 && r.access === 0, "cleanup revokes a grant that went idle without being presented again, and its tokens", r);
    const ia = (await db.query(`select payload from audit_log where kind = 'oauth.idle_grants_revoked' and payload->'grant_ids' ? $1`, [g])).rowCount;
    check(ia === 1, "cleanup's idle revocation is audited with that grant's ID", { matching: ia });
    check((await tool(t.access_token, "whoami", {})).http === 401, "the idle grant's access token stays refused after cleanup");
  }

  // ---------- owner page: session, revoke, revoke all ----------
  const ownerNoSession = await fetch(`${BASE}/owner/api/grants`, { headers: { "x-relay-owner": "1" } });
  check(ownerNoSession.status === 401, "owner API without a passkey session: 401", ownerNoSession.status);
  await page.goto(`${BASE}/owner/`);
  await page.waitForSelector("text=Connections", { timeout: 10000 }).catch(() => {});
  check(await page.isVisible("text=Connections"), "owner page lists connections for the signed-in owner");
  const noHeader = await page.evaluate(async () => (await fetch("/owner/api/grants/revoke-all", { method: "POST" })).status);
  check(noHeader === 403, "owner write without the same-origin header refused (CSRF guard)", noHeader);
  const live = await login(client);
  const liveGrant = (await db.query(`select grant_id from oauth_grants order by created_at desc limit 1`)).rows[0].grant_id;
  check((await tool(live.access_token, "whoami", {})).ok === true, "fresh authorization after earlier revocations works (passkey required each time)");
  await page.goto(`${BASE}/owner/`);
  const rv = await page.evaluate(async (id) => (await fetch(`/owner/api/grants/${id}/revoke`, { method: "POST", headers: { "x-relay-owner": "1" } })).json(), liveGrant);
  const afterRevoke = await tool(live.access_token, "whoami", {});
  check(rv.revoked === true && afterRevoke.http === 401 && /invalid_token/.test(afterRevoke.www ?? ""), "owner-page revoke takes effect on the next request (401 invalid_token)");
  check((await token({ grant_type: "refresh_token", refresh_token: live.refresh_token, client_id: client.client_id })).status === 400, "revoked grant can't refresh");
  const l2 = await login(client), l3 = await login(client);
  const unexchanged = await authorize(client); // approved, not yet exchanged
  await page.goto(`${BASE}/owner/`);
  const all = await page.evaluate(async () => (await fetch(`/owner/api/grants/revoke-all`, { method: "POST", headers: { "x-relay-owner": "1" } })).json());
  check(all.revoked >= 2 && (await tool(l2.access_token, "whoami", {})).http === 401 && (await tool(l3.access_token, "whoami", {})).http === 401, "revoke all ends every live grant", all);
  const late = await token({ grant_type: "authorization_code", code: unexchanged.code, code_verifier: unexchanged.verifier, client_id: client.client_id, redirect_uri: CB, resource: RESOURCE });
  check(all.codes_revoked >= 1 && late.status === 400 && late.error === "invalid_grant", "revoke all also voids an approved code not yet exchanged (it can't create a grant afterwards)", { codes: all.codes_revoked, status: late.status });
  const denyNoHeader = await fetch(`${BASE}/owner/consent/deny`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request: "x" }) });
  const logoutNoHeader = await fetch(`${BASE}/owner/logout`, { method: "POST" });
  check(denyNoHeader.status === 403 && logoutNoHeader.status === 403, "deny and logout need the same-origin header too", [denyNoHeader.status, logoutNoHeader.status]);
  {
    // The redirect policy is checked again at approval, not only when the request was parked.
    const { challenge } = pkce();
    await page.goto(`${BASE}/authorize?` + form({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope: "relay.read", state: "policy" }));
    const req = keep(new URL(page.url()).searchParams.get("request"));
    await db.query(`update oauth_pending_requests set redirect_uri = 'http://evil.example/cb' where request_hash = $1`, [sha(req)]);
    await page.waitForSelector("#ok"); await page.check("input[value=observe]");
    const [resp] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/owner/consent/approve")), page.click("#ok")]);
    const body = await resp.json().catch(() => ({}));
    const evil = (await db.query(`select count(*)::int n from oauth_codes where redirect_uri = 'http://evil.example/cb'`)).rows[0].n;
    check(resp.status() === 400 && body.error === "redirect_not_allowed" && evil === 0, "approval re-checks the pending request's redirect against the current policy; no code issued", { status: resp.status(), body, evil });
  }
  {
    // remove-client: one transaction under the issuance lock.
    const rc = await register({ client_name: "removable", redirect_uris: [CB], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    const t = await login(rc);
    const gid = (await db.query(`select grant_id from oauth_grants where client_id = $1 and revoked_at is null`, [rc.client_id])).rows[0].grant_id;
    await authorize(rc); // an approved code, not exchanged
    const { challenge } = pkce();
    await page.goto(`${BASE}/authorize?` + form({ response_type: "code", client_id: rc.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope: "relay.read", state: "parked" }));
    keep(new URL(page.url()).searchParams.get("request")); // a pending request, never approved
    const holds = async () => (await db.query(
      `select (select count(*)::int from oauth_clients where client_id = $1) clients,
              (select count(*)::int from oauth_grants where client_id = $1 and revoked_at is null) live,
              (select count(*)::int from oauth_grants where client_id = $1) grants,
              (select count(*)::int from oauth_codes where client_id = $1) codes,
              (select count(*)::int from oauth_pending_requests where client_id = $1) pending`, [rc.client_id])).rows[0];
    const start = await holds();
    check(start.clients === 1 && start.live === 1 && start.codes >= 2 && start.pending >= 1, "remove-client setup: a client with a live grant, an unexchanged code and a pending request", start);
    // Atomicity: a failure at the last step leaves everything as it was, grant still live.
    await db.query(`create or replace function oauth_test_block_delete() returns trigger language plpgsql as $f$ begin raise exception 'blocked by test'; end $f$`);
    await db.query(`create trigger oauth_test_block before delete on oauth_clients for each row when (old.client_name = 'removable') execute function oauth_test_block_delete()`);
    const failed = await cli(["dist/scripts/oauthGrants.js", "remove-client", rc.client_id]);
    await db.query(`drop trigger oauth_test_block on oauth_clients`); await db.query(`drop function oauth_test_block_delete()`);
    const afterFail = await holds();
    check(failed.code !== 0 && /blocked by test/.test(failed.out) && JSON.stringify(afterFail) === JSON.stringify(start) && (await tool(t.access_token, "whoami", {})).ok === true,
      "remove-client failing at its last step changes nothing: the grant stays live (one transaction)", { code: failed.code, afterFail });
    // Serialization: while the issuance lock is held elsewhere, remove-client waits and changes nothing.
    const holder = await holdIssuanceLock();
    const pending = cli(["dist/scripts/oauthGrants.js", "remove-client", rc.client_id]);
    const waited = await waitForLockWaiter(holder.pid);
    const midway = await holds();
    await holder.c.query("commit"); holder.c.release();
    check(waited && JSON.stringify(midway) === JSON.stringify(start), "remove-client waits for the issuance lock and changes nothing until it has it", { waited, midway });
    const done = await pending;
    const end = await holds();
    check(done.code === 0 && end.clients === 0 && end.grants === 0 && end.codes === 0 && end.pending === 0, "remove-client removes the client, its grants, unexchanged codes and pending requests together", { code: done.code, end });
    check((await tool(t.access_token, "whoami", {})).http === 401, "the removed client's access token is refused");
    const a = (await db.query(`select payload as detail from audit_log where kind = 'oauth.client_removed' order by audit_id desc limit 1`)).rows[0]?.detail;
    check(a?.client_id === rc.client_id && Array.isArray(a?.grant_ids) && a.grant_ids.includes(gid), "remove-client is audited with the grant IDs it revoked", a);
  }
  {
    // remove-client vs cleanup, on the rows they both touch: an old revoked grant with a used
    // code still linked. They lock those rows in opposite orders, so both must take the
    // issuance lock first. Hold it, start both, require both to queue behind it, release.
    const { purgeExpired } = await import(path.join(ROOT, "dist/oauth/provider.js"));
    const rc = await register({ client_name: "removable-2", redirect_uris: [CB], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    const og = (await db.query(`insert into oauth_grants (agent_id, client_id, scopes, resource, created_at, revoked_at, revoked_reason) values ($1, $2, '{relay.read}', $3, now() - interval '60 days', now() - interval '31 days', 'test') returning grant_id`, [GPT, rc.client_id, RESOURCE])).rows[0].grant_id;
    await db.query(`insert into oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge, resource, expires_at, used_at, grant_id) values ($1, $2, $3, '{relay.read}', $4, 'x', $5, now() - interval '31 days', now() - interval '31 days', $6)`, ["rm2-code-" + run, rc.client_id, GPT, CB, RESOURCE, og]);
    const holder = await holdIssuanceLock();
    const removal = cli(["dist/scripts/oauthGrants.js", "remove-client", rc.client_id]);
    const cleanup = purgeExpired().then(() => "ok", (e) => e.message);
    const bothQueued = await waitForLockWaiter(holder.pid, 2);
    await holder.c.query("commit"); holder.c.release();
    const [r, p] = await Promise.all([removal, cleanup]);
    const left = (await db.query(`select (select count(*)::int from oauth_clients where client_id = $1) clients, (select count(*)::int from oauth_grants where grant_id = $2) grants`, [rc.client_id, og])).rows[0];
    check(bothQueued && r.code === 0 && p === "ok" && left.clients === 0 && left.grants === 0,
      "remove-client and cleanup on the same old grant both wait for the issuance lock, then both succeed (no deadlock)", { bothQueued, removal: r.code, cleanup: p, left });
  }
  const ch = await db.query(`select challenge from webauthn_challenges`);
  check(ch.rowCount > 0 && ch.rows.every((r) => /^[0-9a-f]{64}$/.test(r.challenge)), "WebAuthn challenges are stored only as SHA-256 hashes", { n: ch.rowCount });
  {
    await db.query(`insert into owner_passkeys (credential_id, public_key, counter, label) values ($1, '\\x00', 0, 'spare')`, ["spare-" + run]);
    const removed = await page.evaluate(async (id) => (await fetch(`/owner/api/passkeys/${encodeURIComponent(id)}/revoke`, { method: "POST", headers: { "x-relay-owner": "1" } })).json(), "spare-" + run);
    const liveSessions = (await db.query(`select count(*)::int n from owner_sessions where revoked_at is null and expires_at > now()`)).rows[0].n;
    check(removed.revoked === true && liveSessions === 0, "removing a passkey ends owner sessions", { removed, liveSessions });
  }

  // ---------- recovery: a new passkey, every old one revoked ----------
  {
    // Sign in again (removing the spare passkey above ended every session), then leave
    // something of every kind for recovery to clear.
    await page.goto(`${BASE}/owner/`);
    await page.click("#in");
    await page.waitForSelector("text=Connections", { timeout: 10000 }).catch(() => {});
    const liveGrant = await login(client);
    const liveGid = (await db.query(`select grant_id from oauth_grants where revoked_at is null order by created_at desc limit 1`)).rows[0].grant_id;
    const unexchanged = await authorize(client);
    const { challenge } = pkce();
    await page.goto(`${BASE}/authorize?` + form({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", scope: "relay.read", state: "parked" }));
    const parked = keep(new URL(page.url()).searchParams.get("request"));
    const spare = await mint("enroll");
    const seeded = (await db.query(`select (select count(*)::int from owner_sessions where revoked_at is null and expires_at > now()) sessions`)).rows[0];
    check(seeded.sessions >= 1 && (await tool(liveGrant.access_token, "whoami", {})).ok === true, "recovery setup: an owner session, a live grant, an unexchanged code, a pending request and a spare enrollment code", seeded);

    const rc = await mint("recover");
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    const fresh = await newAuthenticator();
    await page.goto(`${BASE}/owner/enroll`);
    await page.fill("#code", rc); await page.fill("#label", "recovered");
    // Lock order: hold the issuance lock as an approval would, start recovery, then take a
    // passkey row lock as that approval's assertion check would. Recovery must be waiting for
    // the issuance lock without holding any passkey row, so the row lock is granted at once.
    const holder = await holdIssuanceLock();
    await page.click("#go");
    const waited = await waitForLockWaiter(holder.pid);
    let rowLock = "ok";
    try { await holder.c.query(`set local lock_timeout = '5s'`); await holder.c.query(`select credential_id from owner_passkeys where revoked_at is null for update`); }
    catch (e) { rowLock = e.message; }
    await holder.c.query(rowLock === "ok" ? "commit" : "rollback").catch(() => {}); holder.c.release();
    await page.waitForFunction(() => /enrolled|fail|invalid/i.test(document.getElementById("msg").textContent), null, { timeout: 15000 }).catch(() => {});
    const recovered = /previous passkeys were revoked/.test(await page.textContent("#msg"));
    // Both must hold: if recovery locked a passkey row first, Postgres breaks the deadlock by
    // aborting one side, so either the row lock or the recovery fails.
    check(waited && rowLock === "ok" && recovered, "recovery waiting behind an in-flight approval's lock order completes, and so does the approval (no deadlock)", { waited, rowLock, recovered });
    check(recovered, "recovery enrolls a new passkey and revokes the old ones");
    const left = await db.query(`select count(*)::int n from owner_passkeys where revoked_at is null`);
    check(left.rows[0].n === 1, "exactly one active passkey after recovery", left.rows[0]);
    const sess = await db.query(`select count(*)::int n from owner_sessions where revoked_at is null and expires_at > now()`);
    check(sess.rows[0].n === 0, "recovery ends every owner session (one was live)", sess.rows[0]);
    check((await tool(liveGrant.access_token, "whoami", {})).http === 401, "recovery revokes live grants");
    const late = await token({ grant_type: "authorization_code", code: unexchanged.code, code_verifier: unexchanged.verifier, client_id: client.client_id, redirect_uri: CB, resource: RESOURCE });
    check(late.status === 400 && late.error === "invalid_grant", "recovery voids approved codes not yet exchanged", { status: late.status });
    const park = (await db.query(`select consumed_at from oauth_pending_requests where request_hash = $1`, [sha(parked)])).rows[0];
    check(park?.consumed_at != null, "recovery voids pending consent requests");
    const sp = (await db.query(`select used_at from owner_enrollment_codes where code_hash = $1`, [sha(spare)])).rows[0];
    check(sp?.used_at != null, "recovery voids other outstanding enrollment codes");
    const a = (await db.query(`select payload as detail from audit_log where kind = 'owner.passkey_recovered' order by audit_id desc limit 1`)).rows[0]?.detail;
    check(Array.isArray(a?.grant_ids) && a.grant_ids.includes(liveGid), "recovery is audited with the grant IDs it revoked", a);
    authenticatorId = fresh;
    check((await login(client)).status === 200, "consent works with the recovered passkey");
  }

  // ---------- bounded registration ----------
  {
    // A client whose only grant was revoked long ago is reclaimed by cleanup.
    const old = `old-client-${run}`;
    await db.query(`insert into oauth_clients (client_id, client_name, redirect_uris, metadata, created_at, last_used_at) values ($1, 'old', '[]', '{}', now() - interval '60 days', now() - interval '45 days')`, [old]);
    await db.query(`insert into oauth_grants (agent_id, client_id, scopes, resource, created_at, revoked_at, revoked_reason) values ($1, $2, '{relay.read}', $3, now() - interval '60 days', now() - interval '45 days', 'test')`, [GPT, old, RESOURCE]);
    const { purgeExpired } = await import(path.join(ROOT, "dist/oauth/provider.js"));
    await purgeExpired();
    check((await db.query(`select 1 from oauth_clients where client_id = $1`, [old])).rowCount === 0, "a client whose grants were revoked long ago is reclaimed, freeing its slot");
    // A used code still pointing at a grant old enough to delete: unlinked and deleted in one statement.
    const og = (await db.query(`insert into oauth_grants (agent_id, client_id, scopes, resource, created_at, revoked_at, revoked_reason) values ($1, $2, '{relay.read}', $3, now() - interval '60 days', now() - interval '31 days', 'test') returning grant_id`, [GPT, client.client_id, RESOURCE])).rows[0].grant_id;
    const ocode = "old-code-" + run;
    await db.query(`insert into oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge, resource, expires_at, used_at, grant_id) values ($1, $2, $3, '{relay.read}', $4, 'x', $5, now() - interval '31 days', now() - interval '31 days', $6)`, [ocode, client.client_id, GPT, CB, RESOURCE, og]);
    let purgeErr = null; try { await purgeExpired(); } catch (e) { purgeErr = e.message; }
    const oc = (await db.query(`select grant_id from oauth_codes where code_hash = $1`, [ocode])).rows[0];
    check(purgeErr === null && (await db.query(`select 1 from oauth_grants where grant_id = $1`, [og])).rowCount === 0 && oc && oc.grant_id === null,
      "cleanup unlinks a used code from a grant revoked over 30 days ago and deletes the grant (end state; the single statement is verified by reading)", { purgeErr, code: oc });
    const n = (await db.query(`select count(*)::int n from oauth_clients`)).rows[0].n;
    for (let i = n; i < 49; i++) await db.query(`insert into oauth_clients (client_id, client_name, redirect_uris, metadata) values ($1, 'filler', '[]', '{}')`, [`filler-${i}-${run}`]);
    const race = await Promise.all(Array.from({ length: 6 }, (_, i) => register({ client_name: "race-" + i, redirect_uris: [CB], token_endpoint_auth_method: "none" })));
    const total = (await db.query(`select count(*)::int n from oauth_clients`)).rows[0].n;
    check(race.filter((r) => r.status === 201).length === 1 && total === 50, "6 concurrent registrations for the last slot: exactly one succeeds, the cap holds at 50", { ok: race.filter((r) => r.status === 201).length, total });
    const over = await register({ client_name: "one-too-many", redirect_uris: [CB], token_endpoint_auth_method: "none" });
    check(over.status === 400 && /limit/.test(over.error_description ?? ""), "client registration past the cap of 50 gets a clean 400", { status: over.status, d: over.error_description });
  }

  // ---------- audit ----------
  const kinds = new Set((await db.query(`select distinct kind from audit_log`)).rows.map((r) => r.kind));
  for (const kind of ["oauth.client_registered", "oauth.consent_approved", "oauth.grant_created", "oauth.grant_revoked", "oauth.refresh_reuse_detected", "owner.passkey_enrolled", "owner.passkey_recovered", "owner.login", "owner.code_minted", "oauth.client_removed", "oauth.idle_grants_revoked"]) {
    check(kinds.has(kind), `audit: ${kind} recorded`);
  }

  // ---------- flag off ----------
  const survivor = await login(client);
  check((await tool(survivor.access_token, "whoami", {})).ok === true, "a live grant works just before the flag is turned off");
  check(!serverLog.includes("staging fault"), "fault injection is inert outside RELAY_ENVIRONMENT=staging, even when armed");
  srv.child.kill();
  await srv.done;

  // ---------- configuration change: grants are bound to the configured identity ----------
  {
    const other = startServer({ OAUTH_AGENT_ID: GPT + "-other" });
    check(await other.ready, "server starts configured for a different restricted identity");
    check((await tool(survivor.access_token, "whoami", {})).http === 401, "after OAUTH_AGENT_ID changes, an existing grant's access token is refused");
    check((await token({ grant_type: "refresh_token", refresh_token: survivor.refresh_token, client_id: client.client_id })).status === 400, "after OAUTH_AGENT_ID changes, an existing grant can't refresh");
    other.child.kill(); await other.done;
  }

  // ---------- ambiguous write (staging fault injection) ----------
  {
    const fsrv = startServer({ RELAY_ENVIRONMENT: "staging", STAGING_FAULT_DROP_SEND_RESPONSES: "1" });
    check(await fsrv.ready, "server starts with one dropped send_message response armed");
    const key = k();
    const args = { project_id: P, to_agent_id: A, body: { t: "ambiguous" }, idempotency_key: key };
    let first; try { first = await tool(survivor.access_token, "send_message", args); } catch (e) { first = { dropped: true }; }
    const rows = async () => (await db.query(`select message_id from messages where idempotency_key = $1 and from_agent_id = $2`, [key, GPT])).rows;
    const afterDrop = await rows();
    check(first.dropped === true && afterDrop.length === 1, "dropped response: the client sees a failure, but the write committed", { first, rows: afterDrop.length });
    const retry = await tool(survivor.access_token, "send_message", args);
    check(retry.ok && retry.data.replayed === true && retry.data.message_id === afterDrop[0].message_id && (await rows()).length === 1, "retry with the same key replays the original, no duplicate");
    const next = await tool(survivor.access_token, "send_message", { ...args, idempotency_key: k() });
    check(next.ok && next.data.replayed === false, "only the armed number of responses is dropped");
    check((serverLog.match(/staging fault: dropping/g) ?? []).length === 1, "the drop is logged once, without content");
    fsrv.child.kill(); await fsrv.done;
  }

  const off = startServer({ OAUTH_ENABLED: "" });
  check(await off.ready, "server starts with OAuth disabled");
  const offMeta = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
  const offOwner = await fetch(`${BASE}/owner/`);
  check(offMeta.status === 404 && offOwner.status === 404, "flag off: OAuth and owner routes don't exist", [offMeta.status, offOwner.status]);
  const offAuthorize = await fetch(`${BASE}/authorize?client_id=${client.client_id}`, { redirect: "manual" });
  const offToken = await fetch(`${BASE}/token`, { method: "POST" });
  check(offAuthorize.status === 404 && offToken.status === 404, "flag off: no new authorization or token issuance possible", [offAuthorize.status, offToken.status]);
  check((await tool(survivor.access_token, "whoami", {})).http === 401, "flag off: an unexpired, unrevoked OAuth access token is rejected");
  check((await tool(bearerA, "whoami", {})).ok, "flag off: bearer agents unaffected");
  off.child.kill(); await off.done;

  // ---------- secrets never persisted ----------
  {
    const tables = (await db.query(`select tablename from pg_tables where schemaname = 'public'`)).rows.map((r) => r.tablename);
    let dump = "";
    for (const t of tables) dump += (await db.query(`select coalesce(string_agg(row_to_json(x)::text, E'\\n'), '') as d from "${t}" x`)).rows[0].d + "\n";
    const stored = [...secrets].filter((v) => dump.includes(v));
    check(stored.length === 0, `database scan: none of ${secrets.size} secret values (codes, tokens, verifiers, enrollment codes, sessions) stored in any of ${tables.length} tables`, { stored: stored.length });
  }

  // ---------- secrets never logged ----------
  const leaked = [...secrets].filter((s) => serverLog.includes(s));
  check(leaked.length === 0, `log scan: none of ${secrets.size} secret values appear in server output`, { leaked: leaked.length });

  console.log("concurrent-refresh outcome (for the reuse-policy decision):", JSON.stringify(concurrentOutcome));
  await browser.close();
  callbackServer.close();
  await db.end();
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => { console.error(String(err).replace(/http[^ "]*authorize[^ "]*/g, "<authorize-url>").slice(0, 1200)); console.log("SERVER LOG TAIL:\n" + serverLog.slice(-1500)); console.log("FAIL crashed"); try { await browser?.close(); } catch {} process.exit(1); });
