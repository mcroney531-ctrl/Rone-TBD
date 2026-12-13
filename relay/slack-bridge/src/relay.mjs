// Relay read client over MCP with the bridge's observe-only bearer identity.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export function relayClient({ url, token }) {
  let c = null;
  async function connect() {
    c = new Client({ name: "relay-slack-bridge", version: "0.1.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  }
  /** { ok, data } | { ok:false, error } for tool errors; throws for transport errors. */
  async function call(name, args) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!c) await connect();
        const r = await c.callTool({ name, arguments: args });
        const t = r.content?.[0]?.text ?? "{}";
        let p; try { p = JSON.parse(t); } catch { p = { error: t }; }
        return r.isError ? { ok: false, error: p.error ?? t } : { ok: true, data: p };
      } catch (e) {
        try { await c?.close(); } catch {}
        c = null;
        if (attempt === 1) throw e;
      }
    }
  }
  return { call };
}
