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
