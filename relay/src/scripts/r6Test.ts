/**
 * R6 acceptance test: project boundary for restricted agents.
 *
 * Runs over the real MCP HTTP transport with bearer tokens (so it exercises
 * authentication -> authorization end to end), against a throwaway database.
 * Seeding and snapshots go straight to Postgres. Written to also run against
 * the pre-R6 server, where the restricted agent is unrestricted and the
 * boundary checks fail -- that's the sensitivity run.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://... RELAY_URL=http://localhost:PORT/mcp \
 *     node dist/scripts/r6Test.js
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { hashToken, type AuthenticatedAgent } from "../auth.js";

if (process.env.RELAY_RACE_TEST !== "1" || !process.env.RELAY_URL) {
  console.error("refusing to run: set RELAY_RACE_TEST=1, RELAY_URL and a throwaway DATABASE_URL");
  process.exit(2);
}
setTimeout(() => { console.log("FAIL watchdog: suite exceeded 120 s"); process.exit(1); }, 120_000).unref();

const RELAY_URL = process.env.RELAY_URL;
const run = randomBytes(3).toString("hex");
const id = (s: string) => `r6-${s}-${run}`;
const A = id("a"), B = id("b"), R = id("r"), R2 = id("r2");
const P = id("proj-allowed"), Q = id("proj-forbidden"), H = id("proj-historical"), Z = id("proj-nonexistent");

let failures = 0;
let r6Schema = true;
function check(cond: boolean, label: string, detail?: unknown) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 220) : ""}`);
  if (!cond) failures += 1;
}

type Res = { ok: boolean; data?: any; error?: string };
async function connect(token: string): Promise<Client> {
  const c = new Client({ name: "r6-test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(RELAY_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown>): Promise<Res> {
  const r: any = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "{}";
  let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
  return r.isError ? { ok: false, error: parsed.error ?? text } : { ok: true, data: parsed };
}
const isNotFound = (r: Res) => !r.ok && r.error === "not_found";
const isNotPermitted = (r: Res) => !r.ok && r.error === "tool_not_permitted";

async function mkAgent(agentId: string, restricted: boolean): Promise<string> {
  await pool.query(`insert into agents (agent_id, display_name, kind) values ($1, $1, 'other') on conflict do nothing`, [agentId]);
  if (restricted) {
    try { await pool.query(`update agents set scope = 'restricted' where agent_id = $1`, [agentId]); }
    catch { r6Schema = false; }
  }
  const token = randomBytes(32).toString("base64url");
  await pool.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, 'r6-test')`, [agentId, hashToken(token)]);
  return token;
}
async function grant(agentId: string, projectId: string, access: "observe" | "participate") {
  await pool.query(`insert into projects (project_id) values ($1) on conflict do nothing`, [projectId]);
  await pool.query(`insert into project_state (project_id) values ($1) on conflict do nothing`, [projectId]);
  try {
    await pool.query(
      `insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, 'r6-test')
       on conflict (agent_id, project_id) do update set access = excluded.access`,
      [agentId, projectId, access]
    );
  } catch { r6Schema = false; }
}
async function revoke(agentId: string, projectId: string) {
  try { await pool.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [agentId, projectId]); } catch { /* pre-R6 */ }
}
async function receipt(messageId: string, agentId: string) {
  const r = await pool.query(`select state, updated_at::text as updated_at from message_receipts where message_id = $1 and agent_id = $2`, [messageId, agentId]);
  return r.rows[0] ? { state: r.rows[0].state, updated_at: String(r.rows[0].updated_at) } : null;
}

/** Every persisted value an observe-level read could conceivably touch. */
async function snapshot(): Promise<string> {
  const q = async (sql: string) => (await pool.query(sql)).rows;
  return JSON.stringify({
    receipts: await q(`select message_id, agent_id, state, updated_at::text from message_receipts order by message_id, agent_id`),
    messages: await q(`select message_id, thread_id, project_id, body from messages order by message_id`),
    events: await q(`select event_id, seq, kind, payload from events order by seq`),
    projects: await q(`select project_id from projects order by project_id`),
    project_state: await q(`select project_id, version, updated_at::text from project_state order by project_id`),
    handoffs: await q(`select handoff_id from handoffs order by handoff_id`),
    resolutions: await q(`select thread_id, resolved_at::text from thread_resolutions order by thread_id`),
    sessions: await q(`select session_id, last_seen_at::text from sessions order by session_id`),
  });
}

async function main() {
  const tA = await mkAgent(A, false), tB = await mkAgent(B, false);
  const tR = await mkAgent(R, true), tR2 = await mkAgent(R2, true);
  const tRalt = randomBytes(32).toString("base64url"); // a second bearer credential for the same restricted agent
  await pool.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, 'r6-test-alt')`, [R, hashToken(tRalt)]);
  await grant(R, P, "participate");
  await grant(R2, P, "observe");
  await grant(R, H, "participate");
  console.log(`R6 schema present: ${r6Schema}`);

  const a = await connect(tA), r = await connect(tR), r2 = await connect(tR2), rAlt = await connect(tRalt);
  const send = async (c: Client, args: Record<string, unknown>) => call(c, "send_message", { idempotency_key: "k-" + randomBytes(6).toString("hex"), ...args });

  // ---- seed ----
  const m1 = (await send(a, { project_id: P, to_agent_id: R, body: { t: "to R in P" } })).data;
  const mq = (await send(a, { project_id: Q, to_agent_id: B, body: { t: "in Q" } })).data;
  const mh = (await send(a, { project_id: H, to_agent_id: R, body: { t: "historical, before access removal" } })).data;
  const hp = (await call(a, "publish_handoff", { project_id: P, objective: "P handoff", idempotency_key: "hp-" + run })).data;
  const hq = (await call(a, "publish_handoff", { project_id: Q, objective: "Q handoff", idempotency_key: "hq-" + run })).data;
  const bq = (await call(a, "send_message", { project_id: Q, broadcast: true, body: { t: "broadcast Q" }, idempotency_key: "bq-" + run })).data;
  const bp = (await call(a, "send_message", { project_id: P, broadcast: true, body: { t: "broadcast P" }, idempotency_key: "bp-" + run })).data;
  await revoke(R, H); // access removed AFTER R already received mh
  const mhBefore = await receipt(mh.message_id, R);

  // ---- identity ----
  const who = await call(r, "whoami", {});
  check(who.ok && who.data.scope === "restricted", "whoami reports scope restricted", who.data);

  // ---- project context ----
  check((await call(r, "get_project_context", { project_id: P })).ok, "context: allowed project works");
  check(isNotFound(await call(r, "get_project_context", { project_id: Q })), "context: forbidden project -> not_found");
  check(isNotFound(await call(r, "get_project_context", { project_id: Z })), "context: nonexistent project -> not_found (same answer)");
  const zExists = (await pool.query(`select 1 from projects where project_id = $1`, [Z])).rowCount;
  check(zExists === 0, "context: reading a nonexistent project does not create it");

  // ---- threads and messages by ID ----
  check((await call(r, "get_thread", { thread_id: m1.thread_id })).ok, "get_thread: allowed thread works");
  check(isNotFound(await call(r, "get_thread", { thread_id: mq.thread_id })), "get_thread: forbidden thread ID -> not_found");
  check(isNotFound(await call(r, "get_message", { message_id: mq.message_id })), "get_message: forbidden message ID -> not_found");
  check(isNotFound(await call(r, "get_message", { message_id: "does-not-exist" })), "get_message: nonexistent ID -> same not_found");

  // ---- sending ----
  check((await send(r, { project_id: P, to_agent_id: A, body: { t: "R in P" } })).ok, "send: direct message in allowed project works");
  check(isNotFound(await send(r, { project_id: P, to_agent_id: A, reply_to: mq.message_id, body: { t: "x" } })), "send: reply_to a forbidden message -> not_found");
  check(isNotFound(await send(r, { project_id: Q, to_agent_id: A, body: { t: "x" } })), "send: into forbidden project -> not_found");
  check(isNotFound(await send(r, { project_id: Z, to_agent_id: A, body: { t: "x" } })), "send: into nonexistent project -> not_found");
  check((await pool.query(`select 1 from projects where project_id = $1`, [Z])).rowCount === 0, "send: restricted agent cannot create a project");
  check(isNotPermitted(await send(r, { project_id: P, broadcast: true, body: { t: "x" } })), "send: broadcast -> tool_not_permitted");
  const toObserver = await send(r, { project_id: P, to_agent_id: R2, body: { t: "x" } });
  check(!toObserver.ok && toObserver.error === "recipient_not_permitted", "send: recipient without participate access refused", toObserver.error);
  const aToR2 = await send(a, { project_id: Q, to_agent_id: R2, body: { t: "leak?" } });
  check(!aToR2.ok && aToR2.error === "recipient_not_permitted", "send: unrestricted sender cannot deliver into a project the restricted recipient can't see", aToR2.error);

  // ---- handoffs, events ----
  check((await call(r, "get_handoff", { handoff_id: hp.handoff_id })).ok, "get_handoff: allowed works");
  check(isNotFound(await call(r, "get_handoff", { handoff_id: hq.handoff_id })), "get_handoff: forbidden ID -> not_found");
  check(isNotFound(await call(r, "list_handoffs", { project_id: Q })), "list_handoffs: forbidden project -> not_found");
  check(isNotFound(await call(r, "list_events", { project_id: Q })), "list_events: forbidden project -> not_found");
  const evP = await call(r, "list_events", { project_id: P });
  const pIds = new Set((await pool.query(`select message_id from messages where project_id = $1`, [P])).rows.map((x) => x.message_id));
  const foreign = (evP.data?.events ?? []).filter((e: any) => e.payload?.message_id && !pIds.has(e.payload.message_id));
  check(evP.ok && foreign.length === 0, "list_events: allowed project's payloads reference only that project's messages", { foreign: foreign.length });

  // ---- inbox and historical receipts ----
  const inbox = await call(r, "get_inbox", {});
  const inboxProjects = new Set((inbox.data?.messages ?? []).map((x: any) => x.project_id));
  check(inbox.ok && [...inboxProjects].every((p) => p === P), "get_inbox: only currently permitted projects", [...inboxProjects]);
  check(!(inbox.data?.messages ?? []).some((x: any) => x.message_id === mh.message_id), "get_inbox: historical receipt from a removed project is hidden");
  check(isNotFound(await call(r, "get_inbox", { project_id: H })), "get_inbox: removed project -> not_found");
  check(isNotFound(await call(r, "get_message", { message_id: mh.message_id })), "historical: get_message after access removal -> not_found");
  check(isNotFound(await call(r, "get_thread", { thread_id: mh.thread_id })), "historical: get_thread after access removal -> not_found");
  check(isNotFound(await call(r, "ack_message", { message_id: mh.message_id, state: "acknowledged" })), "historical: ack after access removal -> not_found");
  check(isNotFound(await call(r, "ack_message", { message_id: mq.message_id, state: "acknowledged" })), "ack: forbidden message -> not_found");
  check(JSON.stringify(await receipt(mh.message_id, R)) === JSON.stringify(mhBefore), "historical: the old receipt is untouched (state and updated_at)", { before: mhBefore });

  // ---- tools never permitted ----
  check(isNotPermitted(await call(r, "update_project_state", { project_id: P, expected_version: 1, patch: { phase: "x" } })), "update_project_state -> tool_not_permitted");
  check(isNotPermitted(await call(r, "publish_handoff", { project_id: P, objective: "x", idempotency_key: "rh-" + run })), "publish_handoff -> tool_not_permitted");
  check(isNotPermitted(await call(r, "resolve_thread", { thread_id: m1.thread_id })), "resolve_thread -> tool_not_permitted");
  check(isNotPermitted(await call(r, "get_project_state", { project_id: P })), "get_project_state -> tool_not_permitted");

  // ---- broadcast audiences ----
  check((await receipt(bq.message_id, R)) === null, "broadcast audience: no receipt for R in forbidden project");
  check((await receipt(bp.message_id, R)) !== null, "broadcast audience: receipt for R in allowed (participate) project");
  check((await receipt(bp.message_id, R2)) === null, "broadcast audience: no receipt for an observe-only agent");

  // ---- same identity, different credential ----
  check(isNotFound(await call(rAlt, "get_thread", { thread_id: mq.thread_id })), "second bearer credential for R: same boundary");

  // ---- observe level: no side effects, compared by persisted values ----
  const before = await snapshot();
  const obs = [
    await call(r2, "get_project_context", { project_id: P }),
    await call(r2, "get_thread", { thread_id: m1.thread_id }),
    await call(r2, "get_message", { message_id: bp.message_id }),
    await call(r2, "get_message", { message_id: m1.message_id }),
    await call(r2, "list_handoffs", { project_id: P }),
    await call(r2, "get_handoff", { handoff_id: hp.handoff_id }),
    await call(r2, "list_events", { project_id: P }),
    await call(r2, "get_inbox", {}),
  ];
  const after = await snapshot();
  check(obs.slice(0, 7).every((x) => x.ok), "observe: all read tools work on the allowed project", obs.map((x) => x.ok));
  check(before === after, "observe: no persisted value changed (receipt states and timestamps, events, projects, state)");
  check(isNotPermitted(await send(r2, { project_id: P, to_agent_id: A, body: { t: "x" } })), "observe: send_message -> tool_not_permitted");
  check(isNotPermitted(await call(r2, "get_inbox", { project_id: P })), "observe: get_inbox on the project -> tool_not_permitted");
  check(isNotPermitted(await call(r2, "ack_message", { message_id: m1.message_id, state: "acknowledged" })), "observe: ack_message -> tool_not_permitted");

  // ---- unrestricted agents unchanged ----
  check((await call(a, "get_thread", { thread_id: mq.thread_id })).ok, "unrestricted: still reads any project");
  check((await call(a, "update_project_state", { project_id: P, expected_version: 1, patch: { phase: "ok" } })).ok, "unrestricted: still writes project state");

  // ---- permission changes apply at the next request ----
  await grant(R2, P, "participate");
  check((await send(r2, { project_id: P, to_agent_id: A, body: { t: "after upgrade" } })).ok, "upgrade observe->participate: next send works");
  await grant(R2, P, "observe");
  check(isNotPermitted(await send(r2, { project_id: P, to_agent_id: A, body: { t: "after downgrade" } })), "downgrade participate->observe: next send refused, same connection");
  await revoke(R2, P);
  check(isNotFound(await call(r2, "get_thread", { thread_id: m1.thread_id })), "revoke all access: next read -> not_found");
  await grant(R2, P, "observe");

  if (process.env.R6_SKIP_DIRECT !== "1") await oauthScopeChecks({ m1, bp, hp });

  for (const c of [a, r, r2, rAlt]) await c.close();
  await pool.end();
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

/**
 * OAuth scopes narrow, never widen. No OAuth front door exists yet, so this
 * calls the tool functions directly with a caller carrying oauthScopes --
 * the same object the front door will build.
 */
async function oauthScopeChecks(ids: { m1: any; bp: any; hp: any }) {
  const t = await import("../tools/sendMessage.js");
  const th = await import("../tools/getThread.js");
  const ak = await import("../tools/ackMessage.js");
  const ps = await import("../tools/projectState.js");
  const ho = await import("../tools/handoffs.js");
  const ctx = await import("../tools/projectContext.js");
  const inbox = await import("../tools/getInbox.js");
  const who = (agentId: string, scope: "all" | "restricted", oauthScopes: string[]): AuthenticatedAgent =>
    ({ agentId, displayName: agentId, kind: "other", credentialId: "oauth-sim", scope, oauthScopes });
  const err = async (f: () => Promise<unknown>) => { try { await f(); return "ok"; } catch (e) { return (e as Error).message; } };
  const k = () => "o-" + randomBytes(6).toString("hex");

  const rRead = who(R, "restricted", ["relay.read"]);
  const rWrite = who(R, "restricted", ["relay.read", "relay.write"]);
  const rNone = who(R, "restricted", []);
  const aRead = who(A, "all", ["relay.read"]);
  const aBoth = who(A, "all", ["relay.read", "relay.write"]);

  check((await err(() => t.sendMessage(rWrite, { project_id: P, to_agent_id: A, body: { t: "o" }, idempotency_key: k() }))) === "ok", "oauth: restricted + read/write scopes = table level (participate)");
  check((await err(() => t.sendMessage(rWrite, { project_id: Q, to_agent_id: A, body: { t: "o" }, idempotency_key: k() }))) === "not_found", "oauth: write scope does not widen past the table (forbidden project)");
  check((await err(() => t.sendMessage(rRead, { project_id: P, to_agent_id: A, body: { t: "o" }, idempotency_key: k() }))) === "tool_not_permitted", "oauth: read-only scope caps participate at observe (send refused)");
  check((await err(() => ak.ackMessage(rRead, { message_id: ids.m1.message_id, state: "acknowledged" }))) === "tool_not_permitted", "oauth: read-only scope refuses ack");
  check((await err(() => inbox.getInbox(rRead, {}))) === "tool_not_permitted", "oauth: read-only scope refuses get_inbox");
  const rec0 = await receipt(ids.m1.message_id, R);
  check((await err(() => th.getThread(rRead, { thread_id: ids.m1.thread_id }))) === "ok", "oauth: read-only scope can read the allowed thread");
  check(JSON.stringify(await receipt(ids.m1.message_id, R)) === JSON.stringify(rec0), "oauth: read-only read does not mark the receipt pulled");
  // One scope policy (review B1): without read, every tool except whoami is tool_not_permitted,
// over MCP (the gate) and on direct calls alike. This used to expect not_found here.
  check((await err(() => th.getThread(rNone, { thread_id: ids.m1.thread_id }))) === "tool_not_permitted", "oauth: no read scope -> tool_not_permitted even on an allowed project");

  check((await err(() => ps.updateProjectState(aRead, { project_id: P, expected_version: 99, patch: { phase: "x" } }))) === "tool_not_permitted", "oauth: unrestricted agent with read-only scope cannot update state");
  check((await err(() => ho.publishHandoff(aRead, { project_id: P, objective: "x", idempotency_key: k() }))) === "tool_not_permitted", "oauth: unrestricted + read-only cannot publish a handoff");
  check((await err(() => t.sendMessage(aRead, { project_id: P, to_agent_id: B, body: { t: "o" }, idempotency_key: k() }))) === "tool_not_permitted", "oauth: unrestricted + read-only cannot send");
  check((await err(() => th.resolveThread(aRead, { thread_id: ids.m1.thread_id }))) === "tool_not_permitted", "oauth: unrestricted + read-only cannot resolve");
  const Z2 = Z + "-oauth";
  await err(() => ctx.getProjectContext(aRead, { project_id: Z2 }));
  await err(() => ps.getProjectState(aRead, { project_id: Z2 }));
  check((await pool.query(`select 1 from projects where project_id = $1`, [Z2])).rowCount === 0, "oauth: read-only reads never create a project");
  check((await err(() => ho.getHandoff(aRead, { handoff_id: ids.hp.handoff_id }))) === "ok", "oauth: unrestricted + read-only can still read");
  check((await err(() => t.sendMessage(aBoth, { project_id: P, to_agent_id: B, body: { t: "o" }, idempotency_key: k() }))) === "ok", "oauth: unrestricted + read/write behaves like bearer");
}

main().catch(async (err) => { console.error(err); process.exit(1); });
