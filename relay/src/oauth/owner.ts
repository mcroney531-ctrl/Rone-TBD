/**
 * Owner surface: passkey enrollment (one-time code generated on the owner's device;
 * only its hash is installed by the CLI), passkey login,
 * passkey-gated OAuth consent, and the narrow owner page (grants, revoke,
 * revoke all, passkeys). Nothing here works without a passkey, except
 * enrollment, which needs a one-time code whose hash only the CLI can install.
 * The code itself reaches this server once, in a POST body, and is hashed on arrival:
 * it is never stored, logged, echoed in errors, or placed in a URL.
 */
import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { audit } from "./audit.js";
import { CHALLENGE_TTL_S, OWNER_SESSION_TTL_S, SCOPE_READ, SCOPE_WRITE, type OAuthConfig } from "./config.js";
import { isAllowedRedirect, ISSUANCE_LOCK, issueAuthorizationCode, newSecret, revokeAllIssued, revokeGrant, sha256 } from "./provider.js";
import { ownerPage, OWNER_JS } from "./pages.js";

const COOKIE = "relay_owner";

class OwnerError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** Consumes a challenge exactly once, and only for the purpose and subject it was issued for. */
async function consumeChallenge(c: PoolClient, challenge: string, purpose: string, boundTo: string): Promise<void> {
  const r = await c.query(
    `update webauthn_challenges set used_at = now()
      where challenge = $1 and purpose = $2 and bound_to = $3 and used_at is null and expires_at > now()
      returning 1`,
    [sha256(challenge), purpose, boundTo]
  );
  if (r.rowCount === 0) throw new OwnerError(400, "challenge_invalid");
}

/** Challenges are stored as their SHA-256, like every other one-time value here. */
async function storeChallenge(challenge: string, purpose: string, boundTo: string) {
  await pool.query(
    `insert into webauthn_challenges (challenge, purpose, bound_to, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))`,
    [sha256(challenge), purpose, boundTo, CHALLENGE_TTL_S]
  );
}

function clientChallenge(response: any): string {
  try {
    const json = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON ?? ""), "base64url").toString("utf8"));
    if (typeof json.challenge === "string") return json.challenge;
  } catch { /* fall through */ }
  throw new OwnerError(400, "malformed_response");
}

export function ownerRouter(cfg: OAuthConfig): Router {
  const r = Router();
  const rpID = cfg.baseUrl.hostname;
  const origin = cfg.baseUrl.origin;
  const secureCookie = cfg.baseUrl.protocol === "https:";

  r.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: cfg.ownerRateLimit, standardHeaders: "draft-7", legacyHeaders: false }));
  // Owner pages are never framed and never cached.
  r.use((_req, res, next) => {
    res.set("X-Frame-Options", "DENY");
    res.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });

  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (err) {
      const status = err instanceof OwnerError ? err.status : 400;
      const message = err instanceof OwnerError ? err.message : "request_failed";
      if (!res.headersSent) res.status(status).json({ error: message });
    }
  };

  async function activePasskeys() {
    const r = await pool.query(`select credential_id, public_key, counter, transports from owner_passkeys where revoked_at is null`);
    return r.rows;
  }

  /** Verifies an assertion from an enrolled, unrevoked passkey and advances its counter. */
  async function verifyAssertion(c: PoolClient, response: any, expectedChallenge: string): Promise<string> {
    const pk = await c.query(
      `select credential_id, public_key, counter, transports from owner_passkeys where credential_id = $1 and revoked_at is null for update`,
      [String(response?.id ?? "")]
    );
    if (pk.rowCount === 0) throw new OwnerError(403, "unknown_passkey");
    const row = pk.rows[0];
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: { id: row.credential_id, publicKey: new Uint8Array(row.public_key), counter: Number(row.counter), transports: row.transports?.length ? row.transports : undefined },
    }).catch(() => ({ verified: false as const }));
    if (!v.verified) throw new OwnerError(403, "passkey_verification_failed");
    const next = v.authenticationInfo.newCounter;
    // A counter that goes backwards means a cloned authenticator (counter 0 = authenticator doesn't count).
    if (Number(row.counter) > 0 && next <= Number(row.counter)) throw new OwnerError(403, "passkey_counter_regressed");
    await c.query(`update owner_passkeys set counter = $2, last_used_at = now() where credential_id = $1`, [row.credential_id, next]);
    return row.credential_id;
  }

  async function sessionValid(req: Request): Promise<boolean> {
    const s = cookie(req, COOKIE);
    if (!s) return false;
    const r = await pool.query(`select 1 from owner_sessions where session_hash = $1 and revoked_at is null and expires_at > now()`, [sha256(s)]);
    return (r.rowCount ?? 0) > 0;
  }

  // A custom header can't be sent cross-site without a CORS preflight, which this server never grants.
  function requireOwnerHeader(req: Request) {
    if (req.method !== "GET" && req.get("x-relay-owner") !== "1") throw new OwnerError(403, "missing_owner_header");
  }

  /** Returns the session's hash, so a consent challenge can be bound to the session that asked for it. */
  async function requireSession(req: Request): Promise<string> {
    requireOwnerHeader(req);
    if (!(await sessionValid(req))) throw new OwnerError(401, "owner_login_required");
    return sha256(cookie(req, COOKIE)!);
  }

  // ---------- pages ----------
  r.get("/app.js", (_req, res) => { res.type("application/javascript").send(OWNER_JS); });
  r.get("/", (_req, res) => { res.type("html").send(ownerPage("home")); });
  r.get("/enroll", (_req, res) => { res.type("html").send(ownerPage("enroll")); });
  r.get("/consent", (_req, res) => { res.type("html").send(ownerPage("consent")); });

  // ---------- enrollment / recovery (one-time CLI code) ----------
  r.post("/enroll/options", wrap(async (req, res) => {
    const code = String(req.body?.code ?? "");
    const c = await pool.query(`select purpose from owner_enrollment_codes where code_hash = $1 and used_at is null and expires_at > now()`, [sha256(code)]);
    if (c.rowCount === 0) throw new OwnerError(403, "enrollment_code_invalid");
    const existing = await activePasskeys();
    const options = await generateRegistrationOptions({
      rpName: "Agent Relay owner",
      rpID,
      userName: "owner",
      userID: new TextEncoder().encode("relay-owner"),
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: p.transports?.length ? p.transports : undefined })),
    });
    await storeChallenge(options.challenge, "register", sha256(code));
    res.json(options);
  }));

  r.post("/enroll/verify", wrap(async (req, res) => {
    const code = String(req.body?.code ?? "");
    const label = String(req.body?.label ?? "").slice(0, 60) || "passkey";
    const response = req.body?.response;
    const challenge = clientChallenge(response);
    const result = await withTransaction(async (c) => {
      // Issuance lock first, before any passkey or code row: recovery revokes everything that
      // approval issues, so it must take locks in the same order approval does (issuance
      // lock, then passkey rows), or the two deadlock. It also serializes concurrent recoveries.
      await c.query(ISSUANCE_LOCK);
      await consumeChallenge(c, challenge, "register", sha256(code));
      const claimed = await c.query(
        `update owner_enrollment_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning purpose`,
        [sha256(code)]
      );
      if (claimed.rowCount === 0) throw new OwnerError(403, "enrollment_code_invalid");
      const purpose = claimed.rows[0].purpose as "enroll" | "recover";
      const v = await verifyRegistrationResponse({
        response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      }).catch(() => ({ verified: false as const }));
      if (!v.verified) throw new OwnerError(400, "registration_verification_failed");
      const cred = v.registrationInfo.credential;
      let revoked = 0;
      let issued: { grants: number; grant_ids: string[]; codes: number; pending: number } = { grants: 0, grant_ids: [], codes: 0, pending: 0 };
      if (purpose === "recover") {
        // Recovery assumes the old passkeys may be compromised: everything they could have
        // approved goes too (connections, unexchanged codes, pending requests), as do other
        // outstanding enrollment and recovery codes. The owner reconnects ChatGPT afterwards.
        revoked = (await c.query(`update owner_passkeys set revoked_at = now() where revoked_at is null`)).rowCount ?? 0;
        await c.query(`update owner_sessions set revoked_at = now() where revoked_at is null`);
        await c.query(`update owner_enrollment_codes set used_at = now() where used_at is null`);
        issued = await revokeAllIssued("owner_recovery", "owner", c);
      }
      await c.query(
        `insert into owner_passkeys (credential_id, public_key, counter, transports, label) values ($1, $2, $3, $4, $5)`,
        [cred.id, Buffer.from(cred.publicKey), cred.counter, cred.transports?.length ? cred.transports : null, label]
      );
      return { purpose, credentialId: cred.id, revoked, issued };
    });
    await audit(result.purpose === "recover" ? "owner.passkey_recovered" : "owner.passkey_enrolled", "owner",
      { credential_id_prefix: result.credentialId.slice(0, 8), label, previous_passkeys_revoked: result.revoked,
        ...(result.purpose === "recover" ? { grants_revoked: result.issued.grants, grant_ids: result.issued.grant_ids, codes_revoked: result.issued.codes, pending_revoked: result.issued.pending } : {}) });
    res.json({ ok: true, purpose: result.purpose });
  }));

  // ---------- login (owner page session) ----------
  r.post("/login/options", wrap(async (_req, res) => {
    const keys = await activePasskeys();
    if (!keys.length) throw new OwnerError(409, "no_passkey_enrolled");
    const options = await generateAuthenticationOptions({
      rpID, userVerification: "required",
      allowCredentials: keys.map((p) => ({ id: p.credential_id, transports: p.transports?.length ? p.transports : undefined })),
    });
    await storeChallenge(options.challenge, "login", "owner");
    res.json(options);
  }));

  r.post("/login/verify", wrap(async (req, res) => {
    const response = req.body?.response;
    const challenge = clientChallenge(response);
    const session = newSecret();
    const credentialId = await withTransaction(async (c) => {
      await consumeChallenge(c, challenge, "login", "owner");
      const id = await verifyAssertion(c, response, challenge);
      await c.query(`insert into owner_sessions (session_hash, expires_at) values ($1, now() + make_interval(secs => $2))`, [sha256(session), OWNER_SESSION_TTL_S]);
      return id;
    });
    await audit("owner.login", "owner", { credential_id_prefix: credentialId.slice(0, 8) });
    res.cookie(COOKIE, session, { httpOnly: true, secure: secureCookie, sameSite: "strict", path: "/owner", maxAge: OWNER_SESSION_TTL_S * 1000 });
    res.json({ ok: true });
  }));

  r.post("/logout", wrap(async (req, res) => {
    requireOwnerHeader(req);
    const s = cookie(req, COOKIE);
    if (s) await pool.query(`update owner_sessions set revoked_at = now() where session_hash = $1`, [sha256(s)]);
    res.clearCookie(COOKIE, { path: "/owner" });
    res.json({ ok: true });
  }));

  // ---------- consent (a fresh passkey assertion per approval, bound to the request and level) ----------
  async function pending(requestId: string) {
    const p = await pool.query(
      `select p.client_id, p.redirect_uri, p.code_challenge, p.state, p.scopes, p.resource, c.client_name
         from oauth_pending_requests p join oauth_clients c on c.client_id = p.client_id
        where p.request_hash = $1 and p.consumed_at is null and p.expires_at > now()`,
      [sha256(requestId)]
    );
    if (p.rowCount === 0) throw new OwnerError(404, "request_not_found_or_expired");
    return p.rows[0];
  }

  const levelScopes = (level: string, requested: string[]): string[] => {
    if (level === "participate") {
      if (!requested.includes(SCOPE_WRITE)) throw new OwnerError(400, "participate_not_requested");
      return [SCOPE_READ, SCOPE_WRITE];
    }
    if (level === "observe") return [SCOPE_READ];
    throw new OwnerError(400, "bad_level");
  };

  r.get("/consent/details", wrap(async (req, res) => {
    const p = await pending(String(req.query.request ?? ""));
    const basic = {
      client_name: p.client_name ?? "(unnamed client)",
      redirect_host: new URL(p.redirect_uri).host,
      requested_scopes: p.scopes,
    };
    // Which identity and projects are at stake is shown only to the signed-in owner.
    if (!(await sessionValid(req))) { res.json({ ...basic, signed_in: false }); return; }
    const projects = await pool.query(
      `select project_id, access from agent_project_access where agent_id = $1 order by project_id`, [cfg.agentId]
    );
    res.json({ ...basic, signed_in: true, agent_id: cfg.agentId, projects: projects.rows });
  }));

  r.post("/consent/options", wrap(async (req, res) => {
    // Approval needs both: a signed-in owner who has seen the details, and a fresh assertion
    // bound to this request, this level and this owner session.
    const session = await requireSession(req);
    const requestId = String(req.body?.request ?? "");
    const level = String(req.body?.level ?? "");
    const p = await pending(requestId);
    levelScopes(level, p.scopes);
    const keys = await activePasskeys();
    if (!keys.length) throw new OwnerError(409, "no_passkey_enrolled");
    const options = await generateAuthenticationOptions({
      rpID, userVerification: "required",
      allowCredentials: keys.map((k) => ({ id: k.credential_id, transports: k.transports?.length ? k.transports : undefined })),
    });
    await storeChallenge(options.challenge, "consent", `${sha256(requestId)}:${level}:${session}`);
    res.json(options);
  }));

  r.post("/consent/approve", wrap(async (req, res) => {
    const session = await requireSession(req);
    const requestId = String(req.body?.request ?? "");
    const level = String(req.body?.level ?? "");
    const response = req.body?.response;
    const challenge = clientChallenge(response);
    const out = await withTransaction(async (c) => {
      // Serialized with revoke-all and recovery: an approval either completes (code issued)
      // before them, and is revoked by them, or starts after them.
      await c.query(ISSUANCE_LOCK);
      // The session must still be valid now, not just when the request arrived.
      const live = await c.query(`select 1 from owner_sessions where session_hash = $1 and revoked_at is null and expires_at > now()`, [session]);
      if (live.rowCount === 0) throw new OwnerError(401, "owner_login_required");
      // The challenge only approves this request at this level, from this session, once.
      await consumeChallenge(c, challenge, "consent", `${sha256(requestId)}:${level}:${session}`);
      const claimed = await c.query(
        `update oauth_pending_requests set consumed_at = now()
          where request_hash = $1 and consumed_at is null and expires_at > now()
          returning client_id, redirect_uri, code_challenge, state, scopes, resource`,
        [sha256(requestId)]
      );
      if (claimed.rowCount === 0) throw new OwnerError(404, "request_not_found_or_expired");
      const p = claimed.rows[0];
      // The redirect policy may have been tightened since the request was parked.
      if (!isAllowedRedirect(cfg, p.redirect_uri)) throw new OwnerError(400, "redirect_not_allowed");
      const scopes = levelScopes(level, p.scopes);
      const credentialId = await verifyAssertion(c, response, challenge);
      const code = await issueAuthorizationCode(c, {
        clientId: p.client_id, agentId: cfg.agentId, scopes,
        redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, resource: p.resource,
      });
      return { p, scopes, credentialId, code };
    });
    const code = out.code;
    await audit("oauth.consent_approved", "owner", { client_id: out.p.client_id, agent_id: cfg.agentId, scopes: out.scopes, credential_id_prefix: out.credentialId.slice(0, 8) });
    const u = new URL(out.p.redirect_uri);
    u.searchParams.set("code", code);
    if (out.p.state) u.searchParams.set("state", out.p.state);
    res.json({ redirect: u.href });
  }));

  r.post("/consent/deny", wrap(async (req, res) => {
    // No session needed to say no, but it must come from this page, not a cross-site post.
    requireOwnerHeader(req);
    const requestId = String(req.body?.request ?? "");
    const claimed = await pool.query(
      `update oauth_pending_requests set consumed_at = now() where request_hash = $1 and consumed_at is null returning client_id, redirect_uri, state`,
      [sha256(requestId)]
    );
    if (claimed.rowCount === 0) throw new OwnerError(404, "request_not_found_or_expired");
    const p = claimed.rows[0];
    await audit("oauth.consent_denied", "owner", { client_id: p.client_id });
    const u = new URL(p.redirect_uri);
    u.searchParams.set("error", "access_denied");
    if (p.state) u.searchParams.set("state", p.state);
    res.json({ redirect: u.href });
  }));

  // ---------- owner page API (passkey session) ----------
  r.get("/api/grants", wrap(async (req, res) => {
    await requireSession(req);
    const g = await pool.query(
      `select g.grant_id, g.agent_id, c.client_name, g.scopes, g.created_at, g.last_used_at, g.refresh_count, g.last_refresh_at, g.revoked_at, g.revoked_reason,
              coalesce((select json_agg(s order by s.last_seen desc) from (select fingerprint, last_seen, calls from oauth_grant_sessions s where s.grant_id = g.grant_id order by last_seen desc limit 5) s), '[]') as sessions
         from oauth_grants g left join oauth_clients c on c.client_id = g.client_id
        order by g.revoked_at is not null, g.created_at desc limit 50`
    );
    const p = await pool.query(`select credential_id, label, created_at, last_used_at from owner_passkeys where revoked_at is null order by created_at`);
    res.json({ grants: g.rows, passkeys: p.rows.map((k) => ({ ...k, credential_id: k.credential_id.slice(0, 8) + "…", id: k.credential_id })) });
  }));

  r.post("/api/grants/:id/revoke", wrap(async (req, res) => {
    await requireSession(req);
    res.json({ revoked: await revokeGrant(String(req.params.id), "owner_revoked", "owner") });
  }));

  r.post("/api/grants/revoke-all", wrap(async (req, res) => {
    await requireSession(req);
    // Grants, and also approved-but-unexchanged codes and pending requests, in one step.
    const out = await revokeAllIssued("owner_revoked_all", "owner");
    res.json({ revoked: out.grants, codes_revoked: out.codes, pending_revoked: out.pending });
  }));

  r.post("/api/passkeys/:id/revoke", wrap(async (req, res) => {
    await requireSession(req);
    // Sessions aren't tied to a key, so removing any passkey ends every owner session,
    // including any opened with the removed key, in the same transaction. Sign in again
    // with a remaining one.
    const k = await withTransaction(async (c) => {
      const r = await c.query(`update owner_passkeys set revoked_at = now() where credential_id = $1 and revoked_at is null returning label`, [String(req.params.id)]);
      if (r.rowCount) await c.query(`update owner_sessions set revoked_at = now() where revoked_at is null`);
      return r;
    });
    if (k.rowCount) await audit("owner.passkey_revoked", "owner", { credential_id_prefix: String(req.params.id).slice(0, 8), label: k.rows[0].label });
    res.json({ revoked: Boolean(k.rowCount) });
  }));

  return r;
}
