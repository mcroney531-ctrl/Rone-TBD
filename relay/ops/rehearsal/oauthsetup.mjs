// One-shot production setup for OAuth enablement stage 1. Runs from the relay directory of the deployed
// build (02bb57b) as a temporary Railway service in the production project, then the service is deleted.
//   MODE=inspect    read-only: projects (IDs, counts), agents (ID, kind, scope), grants, credential and OAuth counts
//   MODE=provision  FS_PROJECT=<project_id>: provision the restricted OAuth identity `chatgpt` with participate on
//                   that project only (the relay's own provisionAgent), revoke its placeholder bearer credential at
//                   once, and prove the placeholder is refused. The token lives only in memory and is never printed.
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const { pool, withTransaction } = await import(process.cwd() + "/dist/db.js");
const { provisionAgent } = await import(process.cwd() + "/dist/provision.js");
const AGENT = "chatgpt";
let fails = 0;
const check = (ok, label, d) => { console.log(`REH ${ok ? "ok  " : "FAIL"} ${label}${d !== undefined ? "  " + JSON.stringify(d) : ""}`); if (!ok) fails++; };
const rows = async (s, p) => (await pool.query(s, p)).rows;
async function state(tag) {
  const a = await rows(`select agent_id, kind, scope from agents where agent_id = $1`, [AGENT]);
  const g = await rows(`select project_id, access from agent_project_access where agent_id = $1 order by project_id`, [AGENT]);
  const c = await rows(`select count(*) filter (where revoked_at is null)::int active, count(*)::int total from agent_credentials where agent_id = $1`, [AGENT]);
  const r = await rows(`select count(*)::int n from agent_credentials c join agents a using (agent_id) where a.scope='restricted' and c.revoked_at is null`);
  const o = await rows(`select (select count(*) from oauth_clients)::int clients, (select count(*) from oauth_grants)::int grants, (select count(*) from oauth_codes)::int codes, (select count(*) from oauth_access_tokens)::int access_tokens, (select count(*) from oauth_refresh_tokens)::int refresh_tokens, (select count(*) from owner_passkeys)::int passkeys`);
  console.log(`REH [${tag}] ${AGENT}: ${JSON.stringify(a[0] ?? null)} grants=${JSON.stringify(g)} credentials=${JSON.stringify(c[0])} active_restricted_credentials_overall=${r[0].n} oauth=${JSON.stringify(o[0])}`);
  return { a: a[0], g, c: c[0], r: r[0].n, o: o[0] };
}
try {
  console.log(`REH oauthsetup mode=${process.env.MODE} commit=${process.env.RAILWAY_GIT_COMMIT_SHA ?? "?"} project=${process.env.RAILWAY_PROJECT_NAME ?? "?"}`);
  if (process.env.RAILWAY_PROJECT_NAME !== "agent-relay-cockpit" && process.env.REH_LOCAL !== "1") throw new Error("not the production project");
  if (process.env.MODE === "inspect") {
    for (const p of await rows(`select p.project_id, p.created_at, (select count(*) from events e where e.project_id = p.project_id)::int events, (select count(*) from messages m where m.project_id = p.project_id)::int messages from projects p order by p.created_at`))
      console.log(`REH project ${JSON.stringify(p)}`);
    for (const a of await rows(`select agent_id, kind, scope from agents order by created_at`)) console.log(`REH agent ${JSON.stringify(a)}`);
    console.log(`REH grants ${JSON.stringify(await rows(`select agent_id, project_id, access from agent_project_access order by 1,2`))}`);
    await state("inspect");
  } else if (process.env.MODE === "provision") {
    const fs = process.env.FS_PROJECT;
    if (!fs || !(await rows(`select 1 from projects where project_id = $1`, [fs])).length) throw new Error(`FS_PROJECT ${fs} does not exist`);
    const before = await state("before");
    if (before.a && before.a.scope !== "restricted") throw new Error(`${AGENT} exists and is not restricted; nothing done`);
    const token = randomBytes(32).toString("base64url");
    await withTransaction((c) => provisionAgent(c, { agentId: AGENT, displayName: "ChatGPT", kind: "gpt", scope: "restricted",
      grants: [{ projectId: fs, access: "participate" }], tokenHash: createHash("sha256").update(token).digest("hex"), label: "placeholder-revoked", grantedBy: "oauth-enablement-stage1" }));
    const rv = await pool.query(`update agent_credentials set revoked_at = now() where agent_id = $1 and revoked_at is null`, [AGENT]);
    console.log(`REH provisioned ${AGENT} (restricted, participate on ${fs}); revoked ${rv.rowCount} placeholder bearer credential(s)`);
    let ok = false, err = "";
    try { const c = new Client({ name: "oauth-setup", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(process.env.RELAY_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const r = await c.callTool({ name: "whoami", arguments: {} }); ok = !r.isError; await c.close(); } catch (e) { err = String(e.message).slice(0, 90); }
    check(!ok, "the revoked placeholder bearer credential is refused", { error: err });
    const after = await state("after");
    check(after.a?.scope === "restricted" && after.a?.kind === "gpt", `${AGENT} is restricted, kind gpt`, after.a);
    check(after.g.length === 1 && after.g[0].project_id === fs && after.g[0].access === "participate", `${AGENT} has exactly one grant: participate on ${fs}`, after.g);
    check(after.c.active === 0, `${AGENT} has no active bearer credential`, after.c);
    check(after.r === 0, "no active restricted credentials anywhere", { active: after.r });
    check(Object.values(after.o).every((n) => n === 0), "no OAuth clients, grants, codes, tokens or passkeys exist", after.o);
  } else throw new Error("MODE must be inspect or provision");
} catch (e) { check(false, "aborted", String(e.message).slice(0, 200)); }
await pool.end();
console.log(`REH oauthsetup DONE failures=${fails}`);
process.exit(fails ? 1 : 0);
