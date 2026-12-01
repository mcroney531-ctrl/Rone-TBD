import type { Response } from "express";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { pool, withTransaction } from "../db.js";
import {
  ACCESS_TOKEN_TTL_S,
  CODE_TTL_S,
  GRANT_IDLE_DAYS,
  MAX_CLIENTS,
  PENDING_REQUEST_TTL_S,
  SCOPE_READ,
  SUPPORTED_SCOPES,
  type OAuthConfig,
} from "./config.js";
import { audit } from "./audit.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newSecret = () => randomBytes(32).toString("base64url");

/** OAuth access tokens carry a prefix so /mcp can tell them from agent bearer tokens without a second lookup. */
export const ACCESS_PREFIX = "rat_";
const REFRESH_PREFIX = "rrt_";
const CODE_PREFIX = "rac_";

/** A grant is idle-expired when its last successful tool call (or creation, if never used) is older than this. */
const IDLE_SQL = `coalesce(g.last_used_at, g.created_at) < now() - interval '${GRANT_IDLE_DAYS} days'`;

/**
 * Serializes every step that issues authority (consent approval issuing a code, code
 * exchange creating a grant) against revoke-all and recovery, so "revoke everything"
 * can't be outrun by an approval or exchange already in flight.
 */
export const ISSUANCE_LOCK = `select pg_advisory_xact_lock(hashtext('agent_relay.oauth_issuance'))`;
/** Serializes client registration, so the cap holds under concurrency. */
const REGISTRATION_LOCK = `select pg_advisory_xact_lock(hashtext('agent_relay.oauth_registration'))`;

export interface OAuthCaller {
  grantId: string;
  agentId: string;
  scopes: string[];
}

export function isAllowedRedirect(cfg: OAuthConfig, raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.username || u.password || u.hash) return false;
  // The transport rule applies first, to every URI, including ones on the exact list:
  // https, or http on loopback only when loopback is explicitly allowed (tests).
  const loopback = cfg.allowLoopbackRedirects && u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (u.protocol !== "https:" && !loopback) return false;
  // With an exact list configured (production), only those callback URIs are accepted.
  if (cfg.redirectUris.length) return cfg.redirectUris.includes(u.href);
  if (loopback) return true;
  return cfg.redirectHosts.includes(u.hostname.toLowerCase()) && !u.port;
}

function sameResource(cfg: OAuthConfig, r: URL | string | undefined): boolean {
  if (r === undefined) return true; // absent: the token is bound to our resource anyway
  const href = typeof r === "string" ? r : r.href;
  return href === cfg.resourceUrl.href;
}

function validateScopes(requested: string[] | undefined): string[] {
  const scopes = requested && requested.length ? [...new Set(requested)] : [SCOPE_READ];
  const unknown = scopes.filter((s) => !SUPPORTED_SCOPES.includes(s));
  if (unknown.length) throw new InvalidScopeError(`unsupported scope: ${unknown.join(" ")}`);
  return scopes;
}

export class RelayOAuthProvider implements OAuthServerProvider {
  constructor(private readonly cfg: OAuthConfig) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    const cfg = this.cfg;
    return {
      async getClient(clientId: string) {
        const r = await pool.query(`select metadata from oauth_clients where client_id = $1`, [clientId]);
        const meta = r.rows[0]?.metadata as OAuthClientInformationFull | undefined;
        // Stored clients are re-checked against the current redirect policy, so tightening the
        // policy retires clients registered under the old one.
        if (meta && !(meta.redirect_uris ?? []).every((u) => isAllowedRedirect(cfg, String(u)))) return undefined;
        return meta;
      },
      async registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at"> & Partial<OAuthClientInformationFull>) {
        // Public clients only (PKCE): no client secret is ever issued or accepted.
        if ((client.token_endpoint_auth_method ?? "client_secret_basic") !== "none" || client.client_secret) {
          throw new InvalidClientMetadataError("only public clients (token_endpoint_auth_method=none) are supported");
        }
        const uris = client.redirect_uris ?? [];
        if (!uris.length || !uris.every((u) => isAllowedRedirect(cfg, String(u)))) {
          throw new InvalidClientMetadataError("redirect_uris must be https on an allowed host");
        }
        await purgeExpired();
        const clientId = client.client_id ?? randomBytes(16).toString("hex");
        const full = { ...client, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000) } as OAuthClientInformationFull;
        // Count and insert under one lock, so concurrent registrations can't overshoot the cap.
        const inserted = await withTransaction(async (c) => {
          await c.query(REGISTRATION_LOCK);
          const ins = await c.query(
            `insert into oauth_clients (client_id, client_name, redirect_uris, metadata)
             select $1, $2, $3, $4 where (select count(*) from oauth_clients) < $5
             returning client_id`,
            [clientId, client.client_name ?? null, JSON.stringify(uris), JSON.stringify(full), MAX_CLIENTS]
          );
          return (ins.rowCount ?? 0) > 0;
        });
        if (!inserted) throw new InvalidClientMetadataError("client registration limit reached");
        await audit("oauth.client_registered", "anonymous", { client_id: clientId, client_name: client.client_name ?? null, redirect_hosts: uris.map((u) => new URL(String(u)).host) });
        return full;
      },
    };
  }

  /** Parks the request and sends the browser to the passkey-gated consent page. Nothing is granted here. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const deny = (error: string, description: string) => {
      const u = new URL(params.redirectUri);
      u.searchParams.set("error", error);
      u.searchParams.set("error_description", description);
      if (params.state) u.searchParams.set("state", params.state);
      res.redirect(302, u.href);
    };
    let scopes: string[];
    try { scopes = validateScopes(params.scopes); } catch { return deny("invalid_scope", "unsupported scope"); }
    if (!sameResource(this.cfg, params.resource)) return deny("invalid_target", "unknown resource");

    const requestId = newSecret();
    await pool.query(
      `insert into oauth_pending_requests (request_hash, client_id, redirect_uri, code_challenge, state, scopes, resource, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
      [sha256(requestId), client.client_id, params.redirectUri, params.codeChallenge, params.state ?? null, scopes, this.cfg.resourceUrl.href, PENDING_REQUEST_TTL_S]
    );
    res.redirect(302, `/owner/consent?request=${encodeURIComponent(requestId)}`);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    // The SDK asks for the PKCE challenge before calling exchangeAuthorizationCode, so replay is caught here too.
    const r = await pool.query(
      `select code_challenge, used_at, grant_id, expires_at > now() as live from oauth_codes where code_hash = $1 and client_id = $2`,
      [sha256(code), client.client_id]
    );
    const row = r.rows[0];
    if (row?.used_at) {
      if (row.grant_id) await revokeGrant(row.grant_id, "authorization_code_replay", "system");
      throw new InvalidGrantError("invalid authorization code");
    }
    if (!row || !row.live) throw new InvalidGrantError("invalid authorization code");
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    if (!sameResource(this.cfg, resource)) throw new InvalidTargetError("unknown resource");
    const codeHash = sha256(code);
    const outcome = await withTransaction(async (c) => {
      await c.query(ISSUANCE_LOCK);
      // Single use: exactly one concurrent exchange can flip used_at.
      const claimed = await c.query(
        `update oauth_codes set used_at = now()
          where code_hash = $1 and client_id = $2 and used_at is null and expires_at > now()
          returning agent_id, scopes, redirect_uri, resource`,
        [codeHash, client.client_id]
      );
      if (claimed.rowCount === 0) {
        const prior = await c.query(`select grant_id from oauth_codes where code_hash = $1 and used_at is not null`, [codeHash]);
        return { replayedGrant: (prior.rows[0]?.grant_id as string | null) ?? null };
      }
      const row = claimed.rows[0];
      // Every authorization here carries a redirect_uri, so the exchange must repeat it exactly
      // (RFC 6749 4.1.3). Omitted or empty is refused, not skipped.
      if (redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri mismatch");
      // The code must still be for the identity and audience this server is configured for.
      if (row.agent_id !== this.cfg.agentId || row.resource !== this.cfg.resourceUrl.href) throw new InvalidGrantError("invalid authorization code");
      const g = await c.query(
        `insert into oauth_grants (agent_id, client_id, scopes, resource) values ($1, $2, $3, $4) returning grant_id`,
        [row.agent_id, client.client_id, row.scopes, row.resource]
      );
      const grantId = g.rows[0].grant_id as string;
      await c.query(`update oauth_codes set grant_id = $2 where code_hash = $1`, [codeHash, grantId]);
      await c.query(`update oauth_clients set last_used_at = now() where client_id = $1`, [client.client_id]);
      return { tokens: await issueTokens(c, grantId, row.scopes) , grantId, agentId: row.agent_id, scopes: row.scopes as string[] };
    });
    if ("replayedGrant" in outcome) {
      // A code used twice means it leaked: revoke whatever it produced (RFC 6749 §4.1.2).
      if (outcome.replayedGrant) await revokeGrant(outcome.replayedGrant, "authorization_code_replay", "system");
      throw new InvalidGrantError("invalid authorization code");
    }
    await audit("oauth.grant_created", "owner", { grant_id: outcome.grantId, agent_id: outcome.agentId, client_id: client.client_id, scopes: outcome.scopes });
    return outcome.tokens;
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    if (!sameResource(this.cfg, resource)) throw new InvalidTargetError("unknown resource");
    const hash = sha256(refreshToken);
    const policy = this.cfg.refreshReuse;
    const outcome = await withTransaction(async (c) => {
      // Lock the grant first, so a concurrent revocation can't interleave with rotation.
      const found = await c.query(
        `select t.grant_id, t.status, g.scopes, g.revoked_at, g.client_id, g.agent_id, g.resource, ${IDLE_SQL} as idle
           from oauth_refresh_tokens t join oauth_grants g on g.grant_id = t.grant_id
          where t.token_hash = $1
          for update of g`,
        [hash]
      );
      if (found.rowCount === 0) return { fail: "unknown" as const };
      const f = found.rows[0];
      if (f.client_id !== client.client_id) return { fail: "unknown" as const };
      if (f.revoked_at) return { fail: "revoked" as const };
      // A grant for another identity or audience (configuration changed since) can't be refreshed.
      if (f.agent_id !== this.cfg.agentId || f.resource !== this.cfg.resourceUrl.href) return { fail: "unknown" as const };
      if (f.idle) return { fail: "idle" as const, grantId: f.grant_id as string };
      if (f.status !== "active") return { fail: "reuse" as const, grantId: f.grant_id as string };
      let granted: string[] = f.scopes;
      if (scopes && scopes.length) {
        // A refresh may narrow scopes, never add any.
        if (!scopes.every((s) => granted.includes(s))) throw new InvalidScopeError("cannot widen scopes on refresh");
        granted = scopes;
      }
      const rotated = await c.query(
        `update oauth_refresh_tokens set status = 'rotated', rotated_at = now()
          where token_hash = $1 and status = 'active' returning grant_id`,
        [hash]
      );
      if (rotated.rowCount === 0) return { fail: "reuse" as const, grantId: f.grant_id as string };
      // Narrowing on refresh is permanent for the grant.
      await c.query(
        `update oauth_grants set refresh_count = refresh_count + 1, last_refresh_at = now(), scopes = $2 where grant_id = $1`,
        [f.grant_id, granted]
      );
      return { tokens: await issueTokens(c, f.grant_id, granted) };
    });
    if ("fail" in outcome) {
      if (outcome.fail === "reuse" && outcome.grantId) {
        // Revoke first: the security action must not depend on the audit write succeeding.
        if (policy === "strict") await revokeGrant(outcome.grantId, "refresh_token_reuse", "system");
        await audit("oauth.refresh_reuse_detected", "system", { grant_id: outcome.grantId, policy });
      }
      if (outcome.fail === "idle" && outcome.grantId) await revokeGrant(outcome.grantId, "idle_expired", "system");
      throw new InvalidGrantError("invalid refresh token");
    }
    return outcome.tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const caller = await this.verify(token);
    if (!caller) throw new InvalidTokenError("invalid or expired access token");
    const exp = await pool.query(`select extract(epoch from expires_at)::bigint as exp from oauth_access_tokens where token_hash = $1`, [sha256(token)]);
    return {
      token,
      clientId: "",
      scopes: caller.scopes,
      expiresAt: Number(exp.rows[0]?.exp ?? 0),
      resource: this.cfg.resourceUrl,
      extra: { agentId: caller.agentId, grantId: caller.grantId },
    };
  }

  /** The check every /mcp request makes: token exists and is unexpired, grant is live and not idle. */
  async verify(token: string): Promise<OAuthCaller | null> {
    if (!token.startsWith(ACCESS_PREFIX)) return null;
    const r = await pool.query(
      `select g.grant_id, g.agent_id, g.resource, g.scopes
         from oauth_access_tokens a
         join oauth_grants g on g.grant_id = a.grant_id
        where a.token_hash = $1 and a.expires_at > now() and g.revoked_at is null and not (${IDLE_SQL})`,
      [sha256(token)]
    );
    if (r.rowCount === 0) return null;
    const row = r.rows[0];
    // Bound to the identity and audience this server is configured for now.
    if (row.resource !== this.cfg.resourceUrl.href || row.agent_id !== this.cfg.agentId) return null;
    return { grantId: row.grant_id, agentId: row.agent_id, scopes: row.scopes };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    // RFC 7009: revoking either token ends the whole grant. Unknown tokens are not an error.
    const h = sha256(request.token);
    const r = await pool.query(
      `select g.grant_id from oauth_grants g
         left join oauth_refresh_tokens rt on rt.grant_id = g.grant_id and rt.token_hash = $1
         left join oauth_access_tokens at on at.grant_id = g.grant_id and at.token_hash = $1
        where g.client_id = $2 and (rt.token_hash is not null or at.token_hash is not null)`,
      [h, client.client_id]
    );
    for (const row of r.rows) await revokeGrant(row.grant_id, "client_revocation", "client");
  }
}

async function issueTokens(c: import("pg").PoolClient, grantId: string, scopes: string[]): Promise<OAuthTokens> {
  const access = ACCESS_PREFIX + newSecret();
  const refresh = REFRESH_PREFIX + newSecret();
  await c.query(
    `insert into oauth_access_tokens (token_hash, grant_id, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256(access), grantId, ACCESS_TOKEN_TTL_S]
  );
  await c.query(`insert into oauth_refresh_tokens (token_hash, grant_id, status) values ($1, $2, 'active')`, [sha256(refresh), grantId]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
}

/**
 * Revokes all issued authority in one transaction, under the issuance lock: every live grant
 * and its tokens, every approved but unexchanged authorization code, and every pending consent
 * request. An approval or exchange in flight either finishes first (and is revoked here) or
 * starts after (and sees nothing to use). Pass a client to run inside a larger transaction.
 */
export async function revokeAllIssued(reason: string, actor: string, within?: import("pg").PoolClient): Promise<{ grants: number; grant_ids: string[]; codes: number; pending: number }> {
  const work = async (c: import("pg").PoolClient) => {
    await c.query(ISSUANCE_LOCK);
    const g = await c.query(`update oauth_grants set revoked_at = now(), revoked_reason = $1 where revoked_at is null returning grant_id`, [reason]);
    const ids = g.rows.map((r) => r.grant_id as string);
    if (ids.length) {
      await c.query(`update oauth_refresh_tokens set status = 'revoked' where grant_id = any($1) and status = 'active'`, [ids]);
      await c.query(`delete from oauth_access_tokens where grant_id = any($1)`, [ids]);
    }
    const codes = await c.query(`update oauth_codes set used_at = now() where used_at is null`);
    const pending = await c.query(`update oauth_pending_requests set consumed_at = now() where consumed_at is null`);
    return { grants: ids.length, grant_ids: ids, codes: codes.rowCount ?? 0, pending: pending.rowCount ?? 0 };
  };
  const out = within ? await work(within) : await withTransaction(work);
  if (!within) await audit("oauth.revoked_all", actor, { reason, ...out });
  return out;
}

/**
 * Removes a client and everything it holds, in one transaction under the issuance lock:
 * its grants (revoked, then deleted with their tokens), its unexchanged codes and its
 * pending requests (deleted with it). An approval or exchange for this client in flight
 * either finishes first and is removed here, or starts after and finds no client.
 */
export async function removeClient(clientId: string, actor: string): Promise<{ removed: boolean; grant_ids: string[] }> {
  const out = await withTransaction(async (c) => {
    await c.query(ISSUANCE_LOCK);
    const g = await c.query(
      `update oauth_grants set revoked_at = now(), revoked_reason = 'client_removed' where client_id = $1 and revoked_at is null returning grant_id`,
      [clientId]
    );
    const ids = g.rows.map((r) => r.grant_id as string);
    await c.query(`update oauth_codes set grant_id = null where grant_id in (select grant_id from oauth_grants where client_id = $1)`, [clientId]);
    // Tokens and session fingerprints go with the grants (on delete cascade); codes and
    // pending requests go with the client.
    await c.query(`delete from oauth_grants where client_id = $1`, [clientId]);
    const d = await c.query(`delete from oauth_clients where client_id = $1`, [clientId]);
    return { removed: (d.rowCount ?? 0) > 0, grant_ids: ids };
  });
  if (out.removed) await audit("oauth.client_removed", actor, { client_id: clientId, grants_revoked: out.grant_ids.length, grant_ids: out.grant_ids });
  return out;
}

/** Ends a grant and everything issued under it. Takes effect on the next request. Idempotent. */
export async function revokeGrant(grantId: string, reason: string, actor: string): Promise<boolean> {
  const done = await withTransaction(async (c) => {
    const g = await c.query(
      `update oauth_grants set revoked_at = now(), revoked_reason = $2 where grant_id = $1 and revoked_at is null returning agent_id, client_id`,
      [grantId, reason]
    );
    if (g.rowCount === 0) return null;
    await c.query(`update oauth_refresh_tokens set status = 'revoked' where grant_id = $1 and status = 'active'`, [grantId]);
    await c.query(`delete from oauth_access_tokens where grant_id = $1`, [grantId]);
    return g.rows[0];
  });
  if (done) await audit("oauth.grant_revoked", actor, { grant_id: grantId, reason, agent_id: done.agent_id, client_id: done.client_id });
  return Boolean(done);
}

/**
 * Creates a single-use code for an approved request. Called only by the passkey-verified
 * consent step, inside its transaction (which holds the issuance lock).
 */
export async function issueAuthorizationCode(c: import("pg").PoolClient, p: {
  clientId: string; agentId: string; scopes: string[]; redirectUri: string; codeChallenge: string; resource: string;
}): Promise<string> {
  const code = CODE_PREFIX + newSecret();
  await c.query(
    `insert into oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge, resource, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
    [sha256(code), p.clientId, p.agentId, p.scopes, p.redirectUri, p.codeChallenge, p.resource, CODE_TTL_S]
  );
  return code;
}

/** Records a successful tool call: the only thing that keeps a grant from idle expiry. */
export async function touchGrant(grantId: string): Promise<void> {
  // A grant that went idle while the request ran stays expired: completion can't revive it.
  await pool.query(`update oauth_grants g set last_used_at = now() where grant_id = $1 and revoked_at is null and not (${IDLE_SQL})`, [grantId]);
}

/** Diagnostic only. The header is unauthenticated and never used for authorization. */
export async function recordSessionFingerprint(cfg: OAuthConfig, grantId: string, header: string | undefined): Promise<void> {
  if (!header || header.length > 512) return;
  const fp = createHmac("sha256", cfg.fingerprintKey).update(header).digest("hex").slice(0, 24);
  await pool.query(
    `insert into oauth_grant_sessions (grant_id, fingerprint) values ($1, $2)
     on conflict (grant_id, fingerprint) do update set last_seen = now(), calls = oauth_grant_sessions.calls + 1`,
    [grantId, fp]
  );
}

/**
 * Bounded growth. Rotated refresh-token hashes stay while their grant is live (reuse
 * detection for the grant's whole lifetime); they go only with the grant.
 *
 * One transaction under the issuance lock, taken first, like every other path that
 * revokes or deletes grants, codes or clients (revoke-all, recovery, remove-client).
 * Without it, cleanup and remove-client lock grant and code rows in opposite orders and
 * can deadlock (round-4 review).
 */
export async function purgeExpired(): Promise<void> {
  const idle = await withTransaction(async (c) => {
    await c.query(ISSUANCE_LOCK);
    // Idle grants are revoked here too, not only when next presented, so a client that
    // simply stops calling still ages out below and frees its registration slot.
    const g = await c.query(
      `update oauth_grants g set revoked_at = now(), revoked_reason = 'idle_expired' where g.revoked_at is null and ${IDLE_SQL} returning grant_id`
    );
    const ids = g.rows.map((r) => r.grant_id as string);
    if (ids.length) {
      await c.query(`update oauth_refresh_tokens set status = 'revoked' where grant_id = any($1) and status = 'active'`, [ids]);
      await c.query(`delete from oauth_access_tokens where grant_id = any($1)`, [ids]);
    }
    await c.query(`delete from oauth_codes where expires_at < now() - interval '1 hour' and (grant_id is null or used_at is null)`);
    await c.query(`delete from oauth_pending_requests where expires_at < now() - interval '1 hour'`);
    await c.query(`delete from oauth_access_tokens where expires_at < now()`);
    await c.query(`delete from webauthn_challenges where expires_at < now() - interval '1 hour'`);
    await c.query(`delete from owner_sessions where expires_at < now() - interval '1 day'`);
    await c.query(`delete from owner_enrollment_codes where expires_at < now() - interval '1 day'`);
    // Revoked grants keep their audit trail in audit_log; their token rows can go after 7 days.
    await c.query(
      `delete from oauth_refresh_tokens t using oauth_grants g
        where t.grant_id = g.grant_id and g.revoked_at is not null and g.revoked_at < now() - interval '7 days'`
    );
    // Revoked grants themselves go after 30 days (their history stays in audit_log), so the
    // clients that held them can be reclaimed below. One statement, one cutoff: the codes
    // unlinked are exactly those pointing at the grants deleted.
    await c.query(
      `with doomed as (select grant_id from oauth_grants where revoked_at < now() - interval '30 days' for update),
            unlinked as (update oauth_codes set grant_id = null where grant_id in (select grant_id from doomed))
       delete from oauth_grants where grant_id in (select grant_id from doomed)`
    );
    // Clients with no grant left, unused for 30 days (or registered and never used for 1 day).
    await c.query(
      `delete from oauth_clients c
        where not exists (select 1 from oauth_grants g where g.client_id = c.client_id)
          and ((c.last_used_at is null and c.created_at < now() - interval '1 day')
            or (c.last_used_at < now() - interval '30 days'))`
    );
    return ids;
  });
  if (idle.length) await audit("oauth.idle_grants_revoked", "system", { grants: idle.length, grant_ids: idle });
}
