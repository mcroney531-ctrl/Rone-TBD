/**
 * OAuth configuration. Everything is off unless OAUTH_ENABLED=true; then the
 * remaining settings are required and checked at startup (see assertOAuthReady).
 */
import { SCOPE_READ, SCOPE_WRITE } from "../authz.js";
export { SCOPE_READ, SCOPE_WRITE };
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE];

export const ACCESS_TOKEN_TTL_S = 15 * 60;
export const CODE_TTL_S = 60;
export const PENDING_REQUEST_TTL_S = 10 * 60;
export const CHALLENGE_TTL_S = 5 * 60;
export const OWNER_SESSION_TTL_S = 30 * 60;
export const ENROLLMENT_CODE_TTL_S = 15 * 60;
export const GRANT_IDLE_DAYS = 30;
export const MAX_CLIENTS = 50;

export type RefreshReusePolicy = "strict" | "reject_only";

export interface OAuthConfig {
  enabled: boolean;
  /** Public origin of this relay, e.g. https://relay.example.app (no trailing slash). */
  baseUrl: URL;
  /** The MCP endpoint tokens are bound to: `${baseUrl}/mcp`. */
  resourceUrl: URL;
  /** The single agent every OAuth grant resolves to. Must be restricted (checked at startup). */
  agentId: string;
  /** Exact hostnames a dynamically registered client may redirect to. */
  redirectHosts: string[];
  /** If set, the only callback URIs accepted (exact match). Set this in production. */
  redirectUris: string[];
  /** Tests only: also allow http://localhost / 127.0.0.1 redirects. */
  allowLoopbackRedirects: boolean;
  /** HMAC key for x-openai-session fingerprints. */
  fingerprintKey: string;
  refreshReuse: RefreshReusePolicy;
  /** Requests per 15 minutes per client address on /owner. */
  ownerRateLimit: number;
}

export function loadOAuthConfig(env = process.env): OAuthConfig {
  const enabled = env.OAUTH_ENABLED === "true";
  const base = (env.OAUTH_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const baseUrl = new URL(base);
  const reuse = (env.OAUTH_REFRESH_REUSE ?? "strict") as RefreshReusePolicy;
  return {
    enabled,
    baseUrl,
    resourceUrl: new URL(`${base}/mcp`),
    agentId: env.OAUTH_AGENT_ID ?? "",
    redirectHosts: (env.OAUTH_REDIRECT_HOSTS ?? "chatgpt.com").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    redirectUris: (env.OAUTH_REDIRECT_URIS ?? "").split(",").map((u) => u.trim()).filter(Boolean).map((u) => new URL(u).href),
    allowLoopbackRedirects: env.OAUTH_ALLOW_LOOPBACK_REDIRECTS === "1",
    fingerprintKey: env.OAUTH_FINGERPRINT_KEY ?? "",
    refreshReuse: reuse === "reject_only" ? "reject_only" : "strict",
    ownerRateLimit: Math.max(1, Number(env.OAUTH_OWNER_RATE_LIMIT ?? 120) || 120),
  };
}
