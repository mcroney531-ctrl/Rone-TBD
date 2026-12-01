import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticate, AuthError } from "./auth.js";
import { buildMcpServer } from "./mcpServer.js";
import { pool } from "./db.js";
import { adminRouter } from "./admin.js";
import { loadOAuthConfig } from "./oauth/config.js";
import { assertOAuthReady, mountOAuth, OAuthTokenInvalid, type OAuthFrontDoor } from "./oauth/index.js";

const app = express();
// Railway puts exactly one proxy in front of the app; rate limits key on the real client address.
app.set("trust proxy", 1);
app.use(express.json());
app.use("/admin", adminRouter);

// Staging-only fault injection for the ambiguous-write test: drop the response to the next N OAuth
// send_message calls after they commit, so the client sees a failure for a write that happened.
// Inert unless RELAY_ENVIRONMENT=staging. Logs only that a drop happened, never content or tokens.
// Two independent conditions: the environment label, and a base URL that is a staging host
// (or localhost, for the test suite). Production fails both. Each drop is counted when the
// send is dispatched, not when it succeeds, so arm exactly as many as the test needs.
const faultRequested = Math.max(0, Math.floor(Number(process.env.STAGING_FAULT_DROP_SEND_RESPONSES ?? 0)) || 0);
const faultHost = (() => { try { return new URL(process.env.OAUTH_BASE_URL ?? "").hostname; } catch { return ""; } })();
const faultAllowed = process.env.RELAY_ENVIRONMENT === "staging" && (/^relay-staging-[a-z0-9]+\.up\.railway\.app$/.test(faultHost) || faultHost === "localhost" || faultHost === "127.0.0.1");
if (faultRequested > 0 && !faultAllowed) console.error("STAGING_FAULT_DROP_SEND_RESPONSES is set but ignored: not a staging deployment");
let stagingDropsLeft = faultAllowed ? faultRequested : 0;
const callsTool = (body: unknown, name: string) =>
  (Array.isArray(body) ? body : [body]).some((m: any) => m?.method === "tools/call" && m?.params?.name === name);

const oauthCfg = loadOAuthConfig();
let oauth: OAuthFrontDoor | null = null;
if (oauthCfg.enabled) {
  // Off by default. With the flag off, none of these routes exist and OAuth tokens are rejected.
  oauth = mountOAuth(app, oauthCfg);
}

app.get("/healthz", async (_req, res) => {
  try {
    await pool.query("select 1");
    res.status(200).json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.post("/mcp", async (req, res) => {
  const header = req.header("authorization");
  const unauthorized = (code: string) => {
    if (oauth) {
      // Points OAuth clients (ChatGPT) at discovery, so an expired or revoked grant leads to a fresh login.
      const err = code === "missing_bearer_token" ? "" : `error="invalid_token", `;
      res.set("WWW-Authenticate", `Bearer ${err}resource_metadata="${oauth.resourceMetadataUrl}"`);
    }
    res.status(401).json({ error: code });
  };
  let caller;
  try {
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    caller = (oauth && token ? await oauth.resolve(token, req) : null) ?? (await authenticate(header));
  } catch (err) {
    unauthorized(err instanceof AuthError || err instanceof OAuthTokenInvalid ? err.message : "auth_failed");
    return;
  }
  if (oauth && oauth.rejectInsufficientScope(caller, req.body, res)) return;
  if (stagingDropsLeft > 0 && caller.grantId && callsTool(req.body, "send_message")) {
    stagingDropsLeft -= 1;
    console.log(`staging fault: dropping the response to an OAuth send_message after commit (${stagingDropsLeft} left)`);
    const drop = () => { req.socket.destroy(); return res; };
    const r = res as any;
    r.writeHead = () => res; r.flushHeaders = () => {}; r.write = () => { drop(); return true; }; r.end = drop;
  }

  const server = buildMcpServer(caller, oauth && caller.grantId ? { onToolSuccess: oauth.onToolSuccess(caller, req) } : {});
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err instanceof Error ? err.message : "internal_error" });
    }
  }
});

const port = Number(process.env.PORT ?? 3000);
(async () => {
  if (oauthCfg.enabled) {
    await assertOAuthReady(oauthCfg);
    console.log(`oauth enabled for agent ${oauthCfg.agentId} (refresh reuse policy: ${oauthCfg.refreshReuse})`);
  }
  app.listen(port, () => {
    console.log(`agent-relay listening on :${port}`);
  });
})().catch((err) => {
  console.error("startup refused:", err instanceof Error ? err.message : err);
  process.exit(1);
});
