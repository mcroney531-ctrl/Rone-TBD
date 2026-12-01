/**
 * Regression tests for the independent R6 review (findings B1-B7, B9). Direct tool calls
 * plus the real MCP tool gate over an in-process transport. Throwaway database only.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://.../throwaway node dist/scripts/r6ReviewTest.js
 */
import { spawn, spawnSync } from "node:child_process";
import express from "express";
import { adminRouter } from "../admin.js";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { pool, withTransaction } from "../db.js";
import type { AuthenticatedAgent } from "../auth.js";
import { buildMcpServer } from "../mcpServer.js";
import { sendMessage } from "../tools/sendMessage.js";
import { getInbox } from "../tools/getInbox.js";
import { getThread, getMessage, resolveThread } from "../tools/getThread.js";
import { getProjectState, updateProjectState } from "../tools/projectState.js";
import { publishHandoff, getHandoff, listHandoffs } from "../tools/handoffs.js";
import { listEvents } from "../tools/events.js";
import { getProjectContext } from "../tools/projectContext.js";
import { recordEvent } from "../projects.js";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and a throwaway DATABASE_URL");
  process.exit(2);
}
setTimeout(() => { console.log("FAIL watchdog: suite exceeded 240 s"); process.exit(1); }, 240_000).unref();

const run = randomBytes(3).toString("hex");
const A = `rv-a-${run}`, R = `rv-r-${run}`, O = `rv-o-${run}`;
const P = `rv-p-${run}`, Q = `rv-q-${run}`, P2 = `rv-p2-${run}`;
let failures = 0;
const check = (ok: boolean, label: string, detail?: unknown) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 220) : ""}`);
  if (!ok) failures++;
};
const who = (agentId: string, scope: "all" | "restricted", oauthScopes?: string[]): AuthenticatedAgent =>
  ({ agentId, displayName: agentId, kind: "other", credentialId: "rv", scope, ...(oauthScopes ? { oauthScopes } : {}) } as AuthenticatedAgent);
const err = async (f: () => Promise<unknown>): Promise<string> => { try { await f(); return "ok"; } catch (e) { return (e as Error).message; } };
const k = () => "k-" + randomBytes(6).toString("hex");
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

async function grant(agent: string, project: string, access: "observe" | "participate") {
  await pool.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, 'rv')
                    on conflict (agent_id, project_id) do update set access = excluded.access`, [agent, project, access]);
}
const revoke = (agent: string, project: string) => pool.query(`delete from agent_project_access where agent_id = $1 and project_id = $2`, [agent, project]);

/** The real MCP tool layer, in process: what an HTTP request gets after authentication. */
async function mcp(caller: AuthenticatedAgent) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(caller);
  await server.connect(st);
  const client = new Client({ name: "rv", version: "1" });
  await client.connect(ct);
  return async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    const body = JSON.parse(r.content?.[0]?.text ?? "{}");
    return r.isError ? (body.error as string) : "ok";
  };
}

async function main() {
  for (const [id, scope] of [[A, "all"], [R, "restricted"], [O, "restricted"]] as const) {
    await pool.query(`insert into agents (agent_id, display_name, kind, scope) values ($1, $1, 'other', $2)`, [id, scope]);
  }
  const a = who(A, "all");
  for (const p of [P, Q, P2]) await withTransaction(async (c) => { await c.query(`insert into projects (project_id) values ($1)`, [p]); await c.query(`insert into project_state (project_id) values ($1)`, [p]); });
  await grant(R, P, "participate"); await grant(O, P, "observe");
  const r = who(R, "restricted");
  const m1 = await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: "hello" }, idempotency_key: k() });

  // ---------- B1: one scope policy, enforced in front of every tool ----------
  {
    const tools: Array<[string, Record<string, unknown>]> = [
      ["get_inbox", {}], ["get_thread", { thread_id: m1.thread_id }], ["get_message", { message_id: m1.message_id }],
      ["get_project_state", { project_id: P }], ["get_project_context", { project_id: P }], ["list_events", { project_id: P }],
      ["list_handoffs", { project_id: P }], ["send_message", { project_id: P, to_agent_id: A, body: { t: "x" }, idempotency_key: k() }],
      ["update_project_state", { project_id: P, expected_version: 99, patch: { phase: "x" } }],
      ["publish_handoff", { project_id: P, objective: "x", idempotency_key: k() }], ["resolve_thread", { thread_id: m1.thread_id }],
      ["ack_message", { message_id: m1.message_id, state: "acknowledged" }], ["get_handoff", { handoff_id: "rv-no-such-handoff" }],
    ];
    for (const [label, scopes] of [["no scopes", [] as string[]], ["write-only", ["relay.write"]]] as const) {
      for (const [agent, scope] of [[A, "all"], [R, "restricted"]] as const) {
        const call = await mcp(who(agent, scope, [...scopes]));
        const results = await Promise.all(tools.map(async ([n, args]) => [n, await call(n, args)] as const));
        // Every tool must be refused for authorization, not fail for some other reason.
        const wrong = results.filter(([, res]) => res !== "tool_not_permitted");
        check(wrong.length === 0, `B1 ${scope} caller with ${label}: every tool (${tools.length}) refused with tool_not_permitted`, { wrong });
        check((await call("whoami", {})) === "ok", `B1 ${scope} caller with ${label}: whoami still answers`);
      }
    }
    const roA = await mcp(who(A, "all", ["relay.read"]));
    check((await roA("get_project_state", { project_id: P })) === "ok", "B1 unrestricted read-only: reading state works");
    for (const n of ["update_project_state", "publish_handoff", "resolve_thread", "send_message"]) {
      const args = tools.find(([t]) => t === n)![1];
      check((await roA(n, args)) === "tool_not_permitted", `B1 unrestricted read-only: ${n} refused`);
    }
    check((await err(() => getProjectState(who(A, "all", []), { project_id: P }))) === "tool_not_permitted", "B1 direct call: get_project_state without read scope refused (not just at the gate)");
    check((await err(() => getThread(who(A, "all", []), { thread_id: "never-existed-" + run }))) === "tool_not_permitted", "B1 direct call: get_thread without read scope refused before the unrestricted empty-thread answer");
    check((await err(() => getMessage(who(A, "all", []), { message_id: m1.message_id }))) === "tool_not_permitted", "B1 direct call: get_message without read scope refused");
    // Refused before any lookup: the handlers use this same pool, so count every query and
    // checkout made during the refused calls. There must be none.
    const noQueries = async (fn: () => Promise<unknown>) => {
      let n = 0;
      const q = pool.query, c = pool.connect;
      (pool as any).query = (...args: any[]) => { n++; return (q as any).apply(pool, args); };
      (pool as any).connect = (...args: any[]) => { n++; return (c as any).apply(pool, args); };
      try { return { error: await err(fn), queries: n }; } finally { (pool as any).query = q; (pool as any).connect = c; }
    };
    for (const [label, fn] of [
      ["get_message (existing ID)", () => getMessage(who(A, "all", []), { message_id: m1.message_id })],
      ["get_message (unknown ID)", () => getMessage(who(A, "all", []), { message_id: "never-existed-" + run })],
      ["get_handoff (unknown ID)", () => getHandoff(who(A, "all", []), { handoff_id: "never-existed-" + run })],
      ["get_thread (unknown ID)", () => getThread(who(A, "all", []), { thread_id: "never-existed-" + run })],
    ] as Array<[string, () => Promise<unknown>]>) {
      const r = await noQueries(fn);
      check(r.error === "tool_not_permitted" && r.queries === 0, `B1 direct call: ${label} without read scope refused with zero database queries`, r);
    }
    check((await err(() => getInbox(who(R, "restricted", ["relay.write"]), {}))) === "tool_not_permitted", "B1 direct call: project-less inbox with write-only scope refused");
    const pulled = await pool.query(`select state from message_receipts where message_id = $1 and agent_id = $2`, [m1.message_id, R]);
    check(pulled.rows[0]?.state === "pending", "B1 refused calls changed no receipts", pulled.rows[0]);
  }

  // ---------- B2: project-local cursor; no global sequence numbers for restricted callers ----------
  {
    // Interleave writes in P and in Q (which R can't see).
    for (let i = 0; i < 3; i++) {
      await sendMessage(a, { project_id: Q, to_agent_id: A, body: { t: "noise" }, idempotency_key: k() });
      await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: `p-${i}` }, idempotency_key: k() });
    }
    const evR = (await listEvents(r, { project_id: P })).events.map((e: any) => e.seq);
    const contiguous = evR.every((s: number, i: number) => s === i + 1);
    check(evR.length > 0 && contiguous, "B2 restricted list_events: cursor is 1..n with no gaps despite writes elsewhere", evR);
    const evA = (await listEvents(a, { project_id: P })).events.map((e: any) => e.seq);
    check(evA.some((s: number, i: number) => i > 0 && s - evA[i - 1] > 1), "B2 unrestricted list_events: global seq contract unchanged (gaps from other projects)", evA);
    const sent = await sendMessage(r, { project_id: P, to_agent_id: A, body: { t: "from r" }, idempotency_key: k() });
    const th = await getThread(r, { thread_id: m1.thread_id });
    const gm = await getMessage(r, { message_id: m1.message_id });
    const inbox = await getInbox(r, { project_id: P });
    check((sent as any).seq === undefined && th.messages.every((m: any) => m.seq === undefined) && (gm as any).seq === undefined && inbox.messages.every((m: any) => m.seq === undefined),
      "B2 restricted: no global message seq in send, thread, message or inbox responses");
    // And on the wire, as the client receives it.
    {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const server = buildMcpServer(r); await server.connect(st);
      const c = new Client({ name: "rv-wire", version: "1" }); await c.connect(ct);
      const texts: string[] = []; let errors = 0;
      for (const [n2, args] of [["send_message", { project_id: P, to_agent_id: A, body: { t: "w" }, idempotency_key: k() }], ["get_thread", { thread_id: m1.thread_id }], ["get_inbox", { project_id: P }], ["get_message", { message_id: m1.message_id }]] as const) {
        const res: any = await c.callTool({ name: n2, arguments: args as any }); texts.push(res.content?.[0]?.text ?? ""); if (res.isError) errors++;
      }
      // Successful responses that carry messages, so "no seq" can't come from an error or empty body.
      check(errors === 0 && texts.every((t) => /"message_id"/.test(t)) && texts.every((t) => !/"seq"\s*:/.test(t)), "B2 restricted: no seq field in any successful message response on the wire", { errors, texts: texts.map((t) => t.slice(0, 40)) });
    }
    check(typeof (await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: "a" }, idempotency_key: k() })).seq === "number", "B2 unrestricted: message seq still returned");
    const ctx = await getProjectContext(r, { project_id: P });
    const nP = Number((await pool.query(`select count(*) n from events where project_id = $1`, [P])).rows[0].n);
    check(ctx.event_seq_high_watermark === nP, "B2 restricted context watermark is the project-local count", { watermark: ctx.event_seq_high_watermark, nP });
    // Pagination.
    const pages: number[] = []; let cur = 0;
    for (let i = 0; i < 50; i++) { const pg2 = (await listEvents(r, { project_id: P, since_seq: cur, limit: 2 })).events; if (!pg2.length) break; pages.push(...pg2.map((e: any) => e.seq)); cur = pg2[pg2.length - 1].seq; }
    check(pages.length === nP && pages.every((s, i) => s === i + 1), "B2 pagination with limit 2 returns every event exactly once, in order", { got: pages.length, nP });
    // Concurrent writers in the same project: a held lower writer must not be skipped.
    const w1 = new pg.Client({ connectionString: process.env.DATABASE_URL }); await w1.connect();
    await w1.query("begin"); await recordEvent(w1 as any, P, A, "held", {});
    const w1Pid = (await w1.query("select pg_backend_pid() p")).rows[0].p;
    const w2 = withTransaction((c) => recordEvent(c, P, A, "second", {}));
    let w2Blocked = false;
    for (let i = 0; i < 200 && !w2Blocked; i++) {
      w2Blocked = (await pool.query(`select count(*)::int n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))`, [w1Pid])).rows[0].n > 0;
      if (!w2Blocked) await new Promise((res) => setTimeout(res, 25));
    }
    check(w2Blocked, "B2 concurrent writers: the second writer is observed waiting on the first");
    const mid = (await listEvents(r, { project_id: P, since_seq: cur })).events;
    await w1.query("commit"); await w1.end(); await w2;
    const after = (await listEvents(r, { project_id: P, since_seq: cur })).events.map((e: any) => e.seq);
    check(mid.length === 0 && after.length === 2 && after[0] === cur + 1 && after[1] === cur + 2, "B2 concurrent writers: second writer waits, tailer sees both, in cursor order", { mid: mid.length, after });
    cur = after[after.length - 1];
    // Permission changes.
    await revoke(R, P);
    check((await err(() => listEvents(r, { project_id: P, since_seq: cur }))) === "not_found", "B2 access removed: cursor reads stop (not_found)");
    await withTransaction((c) => recordEvent(c, P, A, "during-revocation", {}));
    await grant(R, P, "participate");
    const resumed = (await listEvents(r, { project_id: P, since_seq: cur })).events.map((e: any) => e.seq);
    check(resumed.length >= 1 && resumed[0] === cur + 1, "B2 access restored: cursor resumes with no gap", resumed);
    // Scope change: the same agent's cursor switches domain. Never a silent skip.
    {
      const asAll = who(R, "all");
      const g = await listEvents(asAll, { project_id: P });
      const gCur = g.events[g.events.length - 1].seq;
      const localMax = Number((await pool.query(`select max(project_seq) m from events where project_id = $1`, [P])).rows[0].m);
      check(g.cursor_domain === "global" && (await listEvents(r, { project_id: P })).cursor_domain === "project", "B2 list_events states its cursor domain (global vs project)");
      check((await err(() => listEvents(r, { project_id: P, since_seq: gCur, cursor_domain: "global" }))) === "cursor_domain_changed", "B2 all -> restricted with cursor_domain passed back: cursor_domain_changed, not a silent skip");
      check(gCur > localMax && (await err(() => listEvents(r, { project_id: P, since_seq: gCur }))) === "cursor_out_of_range", "B2 all -> restricted, old global cursor without cursor_domain: cursor_out_of_range, not an empty page", { gCur, localMax });
      check((await err(() => listEvents(asAll, { project_id: P, since_seq: 1, cursor_domain: "project" }))) === "cursor_domain_changed", "B2 restricted -> all with cursor_domain passed back: cursor_domain_changed");
      const restart = (await listEvents(r, { project_id: P, since_seq: 0, limit: 500 })).events;
      check(restart.length === localMax, "B2 restarting from 0 after a scope change returns every event", { got: restart.length, localMax });
    }
    const dup = await pool.query(`select count(*)::int n from (select project_id, project_seq from events group by 1, 2 having count(*) > 1) d`).catch(() => ({ rows: [{ n: -1 }] }));
    check(dup.rows[0].n === 0, "B2 no duplicate project_seq anywhere", dup.rows[0]);
  }

  // ---------- B3: denial does the same work for forbidden and missing objects ----------
  {
    const big = await sendMessage(a, { project_id: Q, to_agent_id: A, body: { pad: "x".repeat(20_000) }, idempotency_key: k() });
    for (let i = 0; i < 150; i++) await sendMessage(a, { project_id: Q, to_agent_id: A, reply_to: big.message_id, body: { pad: "y".repeat(20_000), i }, idempotency_key: k() });
    const forbidden: number[] = [], absent: number[] = [];
    for (let i = 0; i < 31; i++) {
      let t = performance.now(); await err(() => getThread(r, { thread_id: big.thread_id })); forbidden.push(performance.now() - t);
      t = performance.now(); await err(() => getThread(r, { thread_id: "missing-" + i })); absent.push(performance.now() - t);
    }
    const f = median(forbidden), m = median(absent);
    check(f < m * 3 + 1, "B3 get_thread denial: a 151-message hidden thread costs about the same as a missing ID", { forbidden_ms: +f.toFixed(2), missing_ms: +m.toFixed(2) });
    check((await err(() => getThread(r, { thread_id: big.thread_id }))) === "not_found" && (await err(() => getThread(r, { thread_id: "nope" }))) === "not_found", "B3 both answer not_found");
  }

  // ---------- B4: structured references ----------
  {
    const hq = await publishHandoff(a, { project_id: Q, objective: "q", idempotency_key: k() });
    const hp0 = await publishHandoff(a, { project_id: P, objective: "p0", idempotency_key: k() });
    check((await err(() => publishHandoff(a, { project_id: P, objective: "p", supersedes: hq.handoff_id, idempotency_key: k() }))) === "supersedes_must_be_in_the_same_project", "B4 write: supersedes into another project refused");
    const hp = await publishHandoff(a, { project_id: P, objective: "p", supersedes: hp0.handoff_id, idempotency_key: k() });
    check((await getHandoff(r, { handoff_id: hp.handoff_id })).supersedes === hp0.handoff_id, "B4 same-project supersedes stays visible");
    const tP = await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: "decide" }, idempotency_key: k() });
    check((await err(() => resolveThread(a, { thread_id: tP.thread_id, decision_ref: { type: "handoff", ref: hq.handoff_id } }))) === "decision_ref_must_be_in_the_same_project", "B4 write: decision_ref into another project refused");
    // Historical rows written before the rule existed (direct SQL, as old code could).
    const hist = await publishHandoff(a, { project_id: P, objective: "historical", idempotency_key: k() });
    await pool.query(`update handoffs set supersedes = $1 where handoff_id = $2`, [hq.handoff_id, hist.handoff_id]);
    await pool.query(`insert into thread_resolutions (thread_id, resolved_by_agent_id, decision_ref) values ($1, $2, $3)
                      on conflict (thread_id) do update set decision_ref = excluded.decision_ref`, [tP.thread_id, A, JSON.stringify({ type: "handoff", ref: hq.handoff_id })]);
    await withTransaction((c) => recordEvent(c, P, A, "thread.resolved", { thread_id: tP.thread_id, decision_ref: { type: "handoff", ref: hq.handoff_id } }));
    const gh = await getHandoff(r, { handoff_id: hist.handoff_id });
    const lh = (await listHandoffs(r, { project_id: P })).handoffs.find((h: any) => h.handoff_id === hist.handoff_id);
    const gt = await getThread(r, { thread_id: tP.thread_id });
    const ev = (await listEvents(r, { project_id: P })).events.filter((e: any) => e.kind === "thread.resolved").pop();
    const json = JSON.stringify([gh, lh, gt.resolved, ev]);
    check(gh.supersedes === null && lh.supersedes === null && gt.resolved?.decision_ref === null && ev?.payload?.decision_ref === null && !json.includes(hq.handoff_id),
      "B4 read: historical cross-project references are hidden from a restricted reader everywhere (handoff, list, resolution, event)");
    check((await getHandoff(a, { handoff_id: hist.handoff_id })).supersedes === hq.handoff_id, "B4 unrestricted readers still see historical references");
    const ext = await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: "ext" }, idempotency_key: k() });
    await resolveThread(a, { thread_id: ext.thread_id, decision_ref: { type: "external", ref: "https://example.com/doc", note: "free text" } });
    check((await getThread(r, { thread_id: ext.thread_id })).resolved?.decision_ref?.type === "external", "B4 external (free-text) references are out of scope and pass through, as documented");
    const ps = await sendMessage(a, { project_id: P, to_agent_id: R, body: { t: "ps" }, idempotency_key: k() });
    await resolveThread(a, { thread_id: ps.thread_id, decision_ref: { type: "project_state", ref: "repo_context" } });
    check((await getThread(r, { thread_id: ps.thread_id })).resolved?.decision_ref?.ref === "repo_context", "B4 project_state references (a field of the thread's own project) are allowed and visible");
  }

  // ---------- B5: idempotency keys scoped per project ----------
  {
    await grant(R, Q, "participate");
    const key = k();
    const inQ = await sendMessage(r, { project_id: Q, to_agent_id: A, body: { t: "q" }, idempotency_key: key });
    await revoke(R, Q);
    const reuse = await err(() => sendMessage(r, { project_id: P, to_agent_id: A, body: { t: "p" }, idempotency_key: key }));
    check(reuse === "ok", "B5 a key used in a project the caller lost access to reveals nothing when reused elsewhere", reuse);
    check((await err(() => sendMessage(r, { project_id: Q, to_agent_id: A, body: { t: "q" }, idempotency_key: key }))) === "not_found", "B5 retrying in the revoked project is denied (no replay of a hidden row)");
    const again = await sendMessage(r, { project_id: P, to_agent_id: A, body: { t: "p" }, idempotency_key: key }).catch((e) => ({ replayed: (e as Error).message }));
    check(again.replayed === true, "B5 same key, same project: still replays", again.replayed);
    const conc = k();
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => sendMessage(r, { project_id: P, to_agent_id: A, body: { t: "c" }, idempotency_key: conc })));
    const rows = await pool.query(`select count(*)::int n from messages where from_agent_id = $1 and idempotency_key = $2`, [R, conc]);
    check(rows.rows[0].n === 1 && rs.every((x) => x.status === "fulfilled"), "B5 10 concurrent sends with one key in one project: one row, all replay", { rows: rows.rows[0].n });
    void inQ;
  }

  // ---------- B6: observe means no change to project data, receipts or collaboration state ----------
  {
    const o = who(O, "restricted");
    const snap = async () => JSON.stringify({
      receipts: (await pool.query(`select message_id, agent_id, state, updated_at::text from message_receipts order by 1, 2`)).rows,
      events: (await pool.query(`select event_id, seq from events order by seq`)).rows,
      messages: (await pool.query(`select message_id from messages order by 1`)).rows,
      projects: (await pool.query(`select project_id from projects order by 1`)).rows,
      state: (await pool.query(`select project_id, version, updated_at::text from project_state order by 1`)).rows,
      handoffs: (await pool.query(`select handoff_id from handoffs order by 1`)).rows,
      resolutions: (await pool.query(`select thread_id, resolved_at::text from thread_resolutions order by 1`)).rows,
      access: (await pool.query(`select agent_id, project_id, access from agent_project_access order by 1, 2`)).rows,
      credentials: (await pool.query(`select credential_id, agent_id, token_hash, revoked_at from agent_credentials order by 1`)).rows, // everything except last_used_at
    });
    const before = await snap();
    await getThread(o, { thread_id: m1.thread_id }); await getMessage(o, { message_id: m1.message_id });
    await listEvents(o, { project_id: P }); await getProjectContext(o, { project_id: P }); await listHandoffs(o, { project_id: P });
    check(before === (await snap()), "B6 observe reads: no change to project data, receipts, collaboration state or credentials (authentication bookkeeping last_used_at is the documented exception)");
  }

  // ---------- B7: unrestricted contract preserved ----------
  {
    const t = await getThread(a, { thread_id: "never-existed-" + run }).catch((e) => ({ error: (e as Error).message }));
    check(JSON.stringify(t) === JSON.stringify({ messages: [], resolved: null }), "B7 unrestricted get_thread on an unknown ID: empty result, as before R6", t);
    check((await err(() => getThread(r, { thread_id: "never-existed-" + run }))) === "not_found", "B7 restricted get_thread on an unknown ID: not_found");
  }

  // ---------- B9: provisioning ----------
  {
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = (args: string[]) => spawnSync(process.execPath, [join(here, "createAgent.js"), ...args], { env: process.env, encoding: "utf8" });
    const noScope = cli([`rv-cli1-${run}`, "x", "gpt"]);
    check(noScope.status !== 0 && (await pool.query(`select 1 from agents where agent_id = $1`, [`rv-cli1-${run}`])).rowCount === 0, "B9 create-agent without --scope refuses and creates nothing");
    const badGrant = cli([`rv-cli2-${run}`, "x", "gpt", "--scope", "restricted", "--grant", `no-such-project-${run}:participate`]);
    const leftovers = await pool.query(`select (select count(*) from agents where agent_id = $1)::int a, (select count(*) from agent_credentials where agent_id = $1)::int c`, [`rv-cli2-${run}`]);
    check(badGrant.status !== 0 && leftovers.rows[0].a === 0 && leftovers.rows[0].c === 0, "B9 a restricted agent with a bad grant: nothing created, no token issued (atomic)", leftovers.rows[0]);
    const good = cli([`rv-cli3-${run}`, "x", "gpt", "--scope", "restricted", "--grant", `${P}:observe`]);
    const st = await pool.query(`select a.scope, (select access from agent_project_access where agent_id = a.agent_id and project_id = $2) acc, (select count(*)::int from agent_credentials where agent_id = a.agent_id) c from agents a where agent_id = $1`, [`rv-cli3-${run}`, P]);
    check(good.status === 0 && st.rows[0]?.scope === "restricted" && st.rows[0]?.acc === "observe" && st.rows[0]?.c === 1, "B9 restricted agent created with its grant and one credential together", st.rows[0]);
    check((await err(() => listEvents({ agentId: R, displayName: R, kind: "other", credentialId: "x" } as unknown as AuthenticatedAgent, { project_id: Q }))) === "not_found", "B9 a caller object without scope is treated as restricted (fails closed)");

    // Concurrent provisioning of one new identity with conflicting scopes (the reviewers' race).
    // A holder creates the agent as scope=all and stays uncommitted; the restricted request
    // starts, is observed waiting on the holder, then the holder commits. The restricted
    // request must issue nothing.
    process.env.ADMIN_SECRET = "rv-admin-" + run;
    const app = express(); app.use(express.json()); app.use("/admin", adminRouter);
    const srv = app.listen(0); const port = (srv.address() as any).port;
    const race = async (path: "cli" | "admin") => {
      const id = `rv-race-${path}-${run}`;
      const holder = new pg.Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
      await holder.query("begin");
      await holder.query(`insert into agents (agent_id, display_name, kind, scope) values ($1, $1, 'gpt', 'all')`, [id]);
      const holderPid = (await holder.query("select pg_backend_pid() p")).rows[0].p;
      const attempt: Promise<{ ok: boolean; out: string }> = path === "cli"
        ? new Promise((resolve) => {
            const ch = spawn(process.execPath, [join(here, "createAgent.js"), id, "x", "gpt", "--scope", "restricted", "--grant", `${P}:observe`], { env: process.env });
            let out = ""; ch.stdout.on("data", (d) => (out += d)); ch.stderr.on("data", (d) => (out += d));
            ch.on("exit", (code) => resolve({ ok: code === 0, out }));
          })
        : fetch(`http://127.0.0.1:${port}/admin/agents`, { method: "POST", headers: { "content-type": "application/json", "x-admin-secret": process.env.ADMIN_SECRET! },
            body: JSON.stringify({ agent_id: id, display_name: "x", kind: "gpt", scope: "restricted", grants: [{ project_id: P, access: "observe" }] }) })
            .then(async (res) => ({ ok: res.ok, out: await res.text() }));
      let waited = false;
      for (let i = 0; i < 400 && !waited; i++) {
        waited = (await pool.query(`select count(*)::int n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))`, [holderPid])).rows[0].n > 0;
        if (!waited) await new Promise((res) => setTimeout(res, 25));
      }
      await holder.query("commit"); await holder.end();
      const res = await attempt;
      const st = await pool.query(`select a.scope, (select count(*)::int from agent_credentials where agent_id = a.agent_id) creds, (select count(*)::int from agent_project_access where agent_id = a.agent_id) grants from agents a where agent_id = $1`, [id]);
      check(waited && !res.ok && /scope_mismatch/.test(res.out) && st.rows[0]?.scope === "all" && st.rows[0]?.creds === 0 && st.rows[0]?.grants === 0,
        `B9 concurrent provisioning via ${path}: the restricted request waited, then refused and issued nothing (agent stays scope=all, no credential)`, { waited, ok: res.ok, out: res.out.slice(0, 120), ...st.rows[0] });
    };
    await race("cli");
    await race("admin");
    srv.close();
  }

  await pool.end();
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); console.log("FAIL crashed"); process.exit(1); });
