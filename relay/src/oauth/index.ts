import type { Express, Request, Response } from "express";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { pool } from "../db.js";
import type { AuthenticatedAgent } from "../auth.js";
import { SUPPORTED_SCOPES, type OAuthConfig } from "./config.js";
import { canWrite } from "../authz.js";
import { ownerRouter } from "./owner.js";
import { ACCESS_PREFIX, RelayOAuthProvider, purgeExpired, recordSessionFingerprint, touchGrant } from "./provider.js";

/** Tools that change state. A token without relay.write gets HTTP 403 for these, before any tool runs. */
const WRITE_TOOLS = new Set(["send_message", "get_inbox", "ack_message", "resolve_thread", "update_project_state", "publish_handoff"]);

export interface OAuthFrontDoor {
  cfg: OAuthConfig;
  resourceMetadataUrl: string;
  /** Resolves an OAuth access token to a caller, or null if the token isn't an OAuth token. Throws on an invalid one. */
  resolve(token: string, req: Request): Promise<AuthenticatedAgent | null>;
  /** Writes the insufficient_scope response if this JSON-RPC body calls a write tool without relay.write. */
  rejectInsufficientScope(caller: AuthenticatedAgent, body: unknown, res: Response): boolean;
  onToolSuccess(caller: AuthenticatedAgent, req: Request): (tool: string) => Promise<void>;
}

export class OAuthTokenInvalid extends Error {}

/** Refuses to enable OAuth unless the target agent exists and is restricted. Fails closed. */
export async function assertOAuthReady(cfg: OAuthConfig): Promise<void> {
  if (!cfg.agentId) throw new Error("OAUTH_ENABLED=true requires OAUTH_AGENT_ID");
  if (!cfg.fingerprintKey || cfg.fingerprintKey.length < 32) throw new Error("OAUTH_ENABLED=true requires OAUTH_FINGERPRINT_KEY (32+ chars)");
  const local = ["localhost", "127.0.0.1"].includes(cfg.baseUrl.hostname);
  if (cfg.baseUrl.protocol !== "https:" && !local) throw new Error("OAUTH_BASE_URL must be https");
  // Loopback callbacks are for the local test suite only.
  if (cfg.allowLoopbackRedirects && !local) throw new Error("OAUTH_ALLOW_LOOPBACK_REDIRECTS is only allowed with a localhost OAUTH_BASE_URL");
  const a = await pool.query(`select scope from agents where agent_id = $1`, [cfg.agentId]);
  if (a.rowCount === 0) throw new Error(`OAUTH_AGENT_ID ${cfg.agentId} does not exist`);
  if (a.rows[0].scope !== "restricted") throw new Error(`OAUTH_AGENT_ID ${cfg.agentId} must be scope=restricted`);
}

export function mountOAuth(app: Express, cfg: OAuthConfig): OAuthFrontDoor {
  const provider = new RelayOAuthProvider(cfg);
  const resourceMetadataUrl = `${cfg.baseUrl.origin}/.well-known/oauth-protected-resource/mcp`;

  app.use("/owner", ownerRouter(cfg));
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: cfg.baseUrl,
      resourceServerUrl: cfg.resourceUrl,
      scopesSupported: SUPPORTED_SCOPES,
      resourceName: "Agent Relay",
      // F1: ChatGPT refreshes before nearly every call; the SDK default (50 / 15 min) is too low.
      tokenOptions: { rateLimit: { windowMs: 15 * 60 * 1000, limit: 600 } },
      authorizationOptions: { rateLimit: { windowMs: 15 * 60 * 1000, limit: 60 } },
      clientRegistrationOptions: { rateLimit: { windowMs: 60 * 60 * 1000, limit: 20 }, clientSecretExpirySeconds: 0 },
      revocationOptions: { rateLimit: { windowMs: 15 * 60 * 1000, limit: 60 } },
    })
  );

  setInterval(() => { purgeExpired().catch((e) => console.error("oauth purge failed:", e instanceof Error ? e.message : e)); }, 60 * 60 * 1000).unref();

  return {
    cfg,
    resourceMetadataUrl,
    async resolve(token, _req) {
      if (!token.startsWith(ACCESS_PREFIX)) return null;
      const oc = await provider.verify(token); // also checks the grant's identity and audience against current config
      if (!oc || oc.agentId !== cfg.agentId) throw new OAuthTokenInvalid("invalid_token");
      const a = await pool.query(`select display_name, kind, scope from agents where agent_id = $1`, [oc.agentId]);
      // Defense in depth: an OAuth identity that is no longer restricted is refused outright.
      if (a.rowCount === 0 || a.rows[0].scope !== "restricted") throw new OAuthTokenInvalid("invalid_token");
      return {
        agentId: oc.agentId,
        displayName: a.rows[0].display_name,
        kind: a.rows[0].kind,
        credentialId: `oauth:${oc.grantId}`,
        scope: "restricted",
        oauthScopes: oc.scopes,
        grantId: oc.grantId,
      };
    },
    rejectInsufficientScope(caller, body, res) {
      // Same policy as everywhere else (authz.canWrite): write counts only together with read.
      if (canWrite(caller)) return false;
      const calls = (Array.isArray(body) ? body : [body]) as any[];
      const writes = calls.some((m) => m?.method === "tools/call" && WRITE_TOOLS.has(String(m?.params?.name)));
      if (!writes) return false;
      res.set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${SUPPORTED_SCOPES.join(" ")}", resource_metadata="${resourceMetadataUrl}"`);
      res.status(403).json({ error: "insufficient_scope" });
      return true;
    },
    onToolSuccess(caller, req) {
      return async () => {
        if (!caller.grantId) return;
        await touchGrant(caller.grantId);
        await recordSessionFingerprint(cfg, caller.grantId, req.header("x-openai-session") ?? undefined);
      };
    },
  };
}
