/**
 * Transactional regression tests for R4 (idempotency claim) and R5 (event
 * cursor), plus the liveness backstops. Runs against a throwaway Postgres
 * only: refuses unless RELAY_RACE_TEST=1. Creates its own agents/projects.
 *
 * The core cases are deterministic: instead of sleeping and hoping two
 * transactions overlap, a competitor transaction is held open and the test
 * waits until Postgres itself reports the contender blocked on a lock
 * (pg_stat_activity) before releasing it. Each core case is written to fail
 * on a41a71b (pre-fix). Randomized stress cases remain as a supplement.
 *
 * A watchdog kills the whole run if anything hangs, so a deadlock fails
 * the suite instead of stalling it.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://... node dist/scripts/raceTest.js [r4|r5|live]
 */
import { Client } from "pg";
import { pool, withTransaction } from "../db.js";
import { hashPayload } from "../idempotency.js";
import { recordEvent, ensureProject } from "../projects.js";
import { sendMessage } from "../tools/sendMessage.js";
import { publishHandoff } from "../tools/handoffs.js";
import { updateProjectState, getProjectState } from "../tools/projectState.js";
import { getMessage } from "../tools/getThread.js";
import { listEvents } from "../tools/events.js";
import type { AuthenticatedAgent } from "../auth.js";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and point DATABASE_URL at a throwaway database");
  process.exit(2);
}

const WATCHDOG_MS = 180_000;
const CASE_DEADLINE_MS = 30_000;
setTimeout(() => {
  console.log(`FAIL watchdog: suite exceeded ${WATCHDOG_MS} ms (something is hung)`);
  process.exit(1);
}, WATCHDOG_MS).unref();

const run = Math.random().toString(36).slice(2, 8);
const A = `race-a-${run}`;
const B = `race-b-${run}`;
const caller = (agentId: string): AuthenticatedAgent => ({ agentId, displayName: agentId, kind: "other", credentialId: "race-test", scope: "all" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(cond: boolean, label: string, detail?: unknown) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures += 1;
}

async function deadline<T>(label: string, p: Promise<T>): Promise<T> {
  const r = await Promise.race([p, sleep(CASE_DEADLINE_MS).then(() => "__deadline__" as const)]);
  if (r === "__deadline__") {
    check(false, `${label}: finished within ${CASE_DEADLINE_MS} ms`, "deadline exceeded");
    console.log(`${failures} FAILED`);
    process.exit(1);
  }
  return r as T;
}

async function settle<T>(ps: Promise<T>[]) {
  const results = await Promise.allSettled(ps);
  return {
    values: results.flatMap((r) => (r.status === "fulfilled" ? [r.value as Awaited<T>] : [])),
    errors: results.flatMap((r) => (r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : [])),
  };
}

/** A dedicated connection outside the app pool, so it doesn't inherit the app's timeouts. */
async function rawClient(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  return c;
}

/**
 * Waits until some backend is blocked *by this specific holder* (its pid appears in
 * that backend's pg_blocking_pids). Unrelated lock waiters elsewhere in the database
 * can't satisfy it, so a pass means the intended contender reached the conflict.
 */
/**
 * True once a backend is waiting on the named holder. With `waiterQuery`, that backend must
 * also be running a statement matching it (e.g. the contender's duplicate insert), so a third
 * writer waiting on the same holder for some other lock can't satisfy it.
 */
async function waitForBlockedBy(holderPid: number, timeoutMs = 10_000, waiterQuery?: string): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await pool.query(
      `select count(*)::int n from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and $1 = any(pg_blocking_pids(pid))
          and ($2::text is null or query ilike $2)`,
      [holderPid, waiterQuery ?? null]
    );
    if (r.rows[0].n >= 1) return true;
    await sleep(10);
  }
  return false;
}
const pidOf = async (c: Client) => (await c.query("select pg_backend_pid() as p")).rows[0].p as number;

async function setup() {
  await pool.query(
    `insert into agents (agent_id, display_name, kind) values ($1,$1,'other'),($2,$2,'other') on conflict do nothing`,
    [A, B]
  );
  const iso = await pool.query("show default_transaction_isolation");
  console.log(`database default_transaction_isolation = ${iso.rows[0].default_transaction_isolation}`);
}

// ---------- R4: idempotency ----------

type Held = { client: Client; pid: number; commit: () => Promise<void> };

/** Holds an uncommitted same-key row open on its own connection. */
async function holdMessage(input: { project_id: string; to_agent_id: string; body: Record<string, unknown>; idempotency_key: string }, id: string): Promise<Held> {
  const c = await rawClient();
  await c.query("begin");
  await c.query(
    `insert into messages (message_id, idempotency_key, request_hash, project_id, thread_id, from_agent_id, to_agent_id, broadcast, body)
     values ($1, $2, $3, $4, $1, $5, $6, false, $7)`,
    [id, input.idempotency_key, hashPayload(input), input.project_id, A, input.to_agent_id, JSON.stringify(input.body)]
  );
  await c.query(`insert into message_receipts (message_id, agent_id) values ($1, $2)`, [id, input.to_agent_id]);
  await c.query(`insert into events (project_id, actor_agent_id, kind, payload) values ($1, $2, 'message.sent', $3)`, [input.project_id, A, JSON.stringify({ message_id: id })]);
  return { client: c, pid: await pidOf(c), commit: async () => { await c.query("commit"); await c.end(); } };
}

async function holdHandoff(input: { project_id: string; objective: string; idempotency_key: string }, id: string): Promise<Held> {
  const c = await rawClient();
  await c.query("begin");
  await c.query(
    `insert into handoffs (handoff_id, idempotency_key, request_hash, project_id, from_agent_id, objective, current_state, decisions_made, important_context, unresolved_questions, files_refs)
     values ($1, $2, $3, $4, $5, $6, '{}', '[]', '{}', '[]', '[]')`,
    [id, input.idempotency_key, hashPayload(input), input.project_id, A, input.objective]
  );
  await c.query(`insert into events (project_id, actor_agent_id, kind, payload) values ($1, $2, 'handoff.published', $3)`, [input.project_id, A, JSON.stringify({ handoff_id: id })]);
  return { client: c, pid: await pidOf(c), commit: async () => { await c.query("commit"); await c.end(); } };
}

/**
 * A contender starts while a competitor holds the same key uncommitted. The
 * test confirms the contender is actually blocked before releasing the
 * competitor, so the interleaving is forced, not hoped for.
 */
async function r4HeldMessage(samePayload: boolean) {
  const label = `R4 held message competitor, ${samePayload ? "same" : "different"} payload`;
  const project = `race-${run}-r4m-${samePayload}`;
  await withTransaction((c) => ensureProject(c, project));
  const key = `k-held-m-${samePayload}-${run}`;
  const held = await holdMessage({ project_id: project, to_agent_id: B, body: { text: "claim" }, idempotency_key: key }, `held-m-${samePayload}-${run}`);
  const contender = settle([sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { text: samePayload ? "claim" : "other" }, idempotency_key: key })]);
  const blocked = await waitForBlockedBy(held.pid, 10_000, "%insert into messages%");
  check(blocked, `${label}: contender observed blocked on the competitor (interleaving forced)`);
  await held.commit();
  const { values, errors } = await deadline(label, contender);
  if (samePayload) {
    check(errors.length === 0 && values[0]?.replayed === true && values[0]?.message_id === `held-m-true-${run}`, `${label}: contender replays the committed row`, { values, errors });
  } else {
    check(errors.length === 1 && errors[0] === "idempotency_conflict", `${label}: contender gets idempotency_conflict`, { values, errors });
  }
  const counts = await pool.query(
    `select (select count(*)::int from messages where from_agent_id = $1 and idempotency_key = $2) msgs,
            (select count(*)::int from message_receipts r join messages m using (message_id) where m.from_agent_id = $1 and m.idempotency_key = $2) receipts,
            (select count(*)::int from events where project_id = $3 and kind = 'message.sent') events`,
    [A, key, project]
  );
  check(counts.rows[0].msgs === 1 && counts.rows[0].receipts === 1 && counts.rows[0].events === 1, `${label}: exactly one message, receipt and event`, counts.rows[0]);
}

async function r4HeldHandoff(samePayload: boolean) {
  const label = `R4 held handoff competitor, ${samePayload ? "same" : "different"} payload`;
  const project = `race-${run}-r4h-${samePayload}`;
  await withTransaction((c) => ensureProject(c, project));
  const key = `k-held-h-${samePayload}-${run}`;
  const held = await holdHandoff({ project_id: project, objective: "claim", idempotency_key: key }, `held-h-${samePayload}-${run}`);
  const contender = settle([publishHandoff(caller(A), { project_id: project, objective: samePayload ? "claim" : "other", idempotency_key: key })]);
  const blocked = await waitForBlockedBy(held.pid, 10_000, "%insert into handoffs%");
  check(blocked, `${label}: contender observed blocked on the competitor (interleaving forced)`);
  await held.commit();
  const { values, errors } = await deadline(label, contender);
  if (samePayload) {
    check(errors.length === 0 && values[0]?.replayed === true && values[0]?.handoff_id === `held-h-true-${run}`, `${label}: contender replays the committed row`, { values, errors });
  } else {
    check(errors.length === 1 && errors[0] === "idempotency_conflict", `${label}: contender gets idempotency_conflict`, { values, errors });
  }
  const counts = await pool.query(
    `select (select count(*)::int from handoffs where from_agent_id = $1 and idempotency_key = $2) handoffs,
            (select count(*)::int from events where project_id = $3 and kind = 'handoff.published') events`,
    [A, key, project]
  );
  check(counts.rows[0].handoffs === 1 && counts.rows[0].events === 1, `${label}: exactly one handoff and one event`, counts.rows[0]);
}

/** Supplementary stress: 20 parallel calls, no forced interleaving. */
async function r4ParallelStress() {
  for (const [kind, same] of [["message", true], ["message", false], ["handoff", true], ["handoff", false]] as const) {
    const project = `race-${run}-r4s-${kind}-${same}`;
    const key = `k-par-${kind}-${same}-${run}`;
    const calls = Array.from({ length: 20 }, (_, i) =>
      kind === "message"
        ? sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { t: same ? "s" : `v${i}` }, idempotency_key: key })
        : publishHandoff(caller(A), { project_id: project, objective: same ? "s" : `v${i}`, idempotency_key: key })
    );
    const { values, errors } = await deadline(`R4 stress ${kind}`, settle<{ replayed: boolean }>(calls));
    const table = kind === "message" ? "messages" : "handoffs";
    const rows = await pool.query(`select 1 from ${table} where from_agent_id = $1 and idempotency_key = $2`, [A, key]);
    const ev = await pool.query(`select count(*)::int n from events where project_id = $1`, [project]);
    const expectedOk = same ? values.length === 20 && values.filter((v) => !v.replayed).length === 1 && errors.length === 0
                            : values.length === 1 && errors.length === 19 && errors.every((e) => e === "idempotency_conflict");
    check(rows.rowCount === 1 && ev.rows[0].n === 1 && expectedOk, `R4 stress ${kind} ${same ? "same" : "different"} payload (20 parallel): 1 row, 1 event, no other errors`, { rows: rows.rowCount, events: ev.rows[0].n, values: values.length, errors: errors.slice(0, 2) });
  }
}

// ---------- R5: event cursor ----------

/**
 * Deterministic commit-order check. W1 inserts an event and holds its
 * transaction open. W2 then inserts an event. Before the fix W2 gets a
 * higher seq and commits first, the tailer advances past W1's seq, and W1's
 * event is never seen. With the fix W2 must block until W1 commits.
 * `raw` makes W1 a plain SQL insert instead of recordEvent.
 */
async function r5OrderedCommit(raw: boolean) {
  const label = `R5 held lower-seq writer (${raw ? "raw SQL" : "recordEvent"})`;
  const project = `race-${run}-r5o-${raw}`;
  await withTransaction((c) => ensureProject(c, project));

  const w1 = await rawClient();
  await w1.query("begin");
  if (raw) {
    await w1.query(`insert into events (project_id, actor_agent_id, kind) values ($1, $2, 'w1')`, [project, A]);
  } else {
    await recordEvent(w1 as unknown as import("pg").PoolClient, project, A, "w1", {});
  }

  const w1Pid = await pidOf(w1);
  const w2 = withTransaction((c) => recordEvent(c, project, A, "w2", {}));
  // Either W2 blocks on W1 specifically (fixed) or it commits right away (pre-fix).
  const w2Blocked = await Promise.race([
    waitForBlockedBy(w1Pid, 2_000),
    w2.then(() => false),
  ]);

  // Tail while W1 is still open.
  const first = await listEvents(caller(A), { project_id: project, since_seq: 0, limit: 100 });
  let cursor = Math.max(0, ...first.events.map((e) => e.seq));
  const seen = new Set(first.events.map((e) => e.event_id));

  await w1.query("commit");
  await w1.end();
  await deadline(label, w2);

  const rest = await listEvents(caller(A), { project_id: project, since_seq: cursor, limit: 100 });
  for (const e of rest.events) { seen.add(e.event_id); cursor = Math.max(cursor, e.seq); }
  const all = await pool.query(`select event_id from events where project_id = $1`, [project]);
  const missed = all.rows.filter((r) => !seen.has(r.event_id)).length;

  check(w2Blocked === true, `${label}: second writer blocks while the first is uncommitted`);
  check(missed === 0, `${label}: tailer misses nothing`, { committed: all.rowCount, missed });
}

/** Supplementary stress: 8 writers, random holds, continuous tailer. */
async function r5TailerStress() {
  const project = `race-${run}-r5s`;
  await withTransaction((c) => ensureProject(c, project));
  const seen = new Set<string>();
  let cursor = 0;
  let stop = false;
  const tailer = (async () => {
    while (!stop) {
      const { events } = await listEvents(caller(A), { project_id: project, since_seq: cursor, limit: 500 });
      for (const e of events) { seen.add(e.event_id); cursor = Math.max(cursor, e.seq); }
      await sleep(20);
    }
  })();
  const writers = Array.from({ length: 8 }, async (_, w) => {
    for (let i = 0; i < 6; i++) {
      await withTransaction(async (c) => {
        await recordEvent(c, project, A, "race.test", { w, i });
        await c.query("select pg_sleep($1)", [Math.random() * 0.3]);
      });
    }
  });
  await deadline("R5 stress", Promise.all(writers));
  await sleep(200);
  const { events } = await listEvents(caller(A), { project_id: project, since_seq: cursor, limit: 500 });
  for (const e of events) seen.add(e.event_id);
  stop = true;
  await tailer;
  const all = await pool.query(`select event_id from events where project_id = $1`, [project]);
  const missed = all.rows.filter((r) => !seen.has(r.event_id)).length;
  check(missed === 0, "R5 stress tailer (48 writes, 8 writers, random holds)", { committed: all.rowCount, missed });
}

// ---------- liveness ----------

/** Mixed traffic including get_message on pending receipts, under a hard deadline. */
async function liveMixedTraffic() {
  const project = `race-${run}-live`;
  await withTransaction((c) => ensureProject(c, project));
  const seeded: string[] = [];
  for (let i = 0; i < 40; i++) {
    seeded.push((await sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { i }, idempotency_key: `live-seed-${run}-${i}` })).message_id);
  }
  const until = Date.now() + 8_000;
  const errors: string[] = [];
  const guard = async (f: () => Promise<unknown>) => { try { await f(); } catch (e) { errors.push(String((e as Error).message)); } };
  const stateWriter = async (who: string) => {
    while (Date.now() < until) {
      const s = await getProjectState(caller(A), { project_id: project });
      await guard(() => updateProjectState(caller(who), { project_id: project, expected_version: Number(s.version), patch: { phase: `${who}-${Date.now()}` } }));
    }
  };
  const messenger = async (i: number) => {
    let n = 0;
    while (Date.now() < until) await guard(() => sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { n }, idempotency_key: `live-${run}-${i}-${n++}` }));
  };
  const reader = async (offset: number) => {
    let n = offset;
    while (Date.now() < until) await guard(() => getMessage(caller(B), { message_id: seeded[n++ % seeded.length] }));
  };
  await deadline("live mixed traffic", Promise.all([
    stateWriter(A), stateWriter(B), messenger(1), messenger(2),
    ...Array.from({ length: 12 }, (_, i) => reader(i * 3)),
  ]));
  check(errors.length === 0, "live: 8 s of project_state + send_message + 12 concurrent get_message readers, no errors", errors.slice(0, 3));
}

/** An abandoned transaction holding the event lock must surface as an error for other writers, not a hang. */
async function liveAbandonedWriter() {
  const project = `race-${run}-abandon`;
  await withTransaction((c) => ensureProject(c, project));
  const stuck = await rawClient();
  await stuck.query("begin");
  await stuck.query(`insert into events (project_id, actor_agent_id, kind) values ($1, $2, 'abandoned')`, [project, A]);
  const t0 = Date.now();
  const caught = await deadline("abandoned writer", withTransaction((c) => recordEvent(c, project, A, "blocked", {})).then(() => null, (e) => e));
  const ms = Date.now() - t0;
  await stuck.query("rollback");
  await stuck.end();
  const e = caught as { code?: string; committed?: unknown; reason?: string } | null;
  check(e?.code === "retryable_not_committed" && e?.committed === false && e?.reason === "55P03" && ms < 15_000,
    "live: writer behind an abandoned event transaction fails with retryable_not_committed, reason 55P03 (lock timeout), committed=false, not a hang", { ms, code: e?.code, reason: e?.reason, committed: e?.committed });
}

/** An unrelated lock waiter must not satisfy waitForBlockedBy (the reviewers' false-positive case). */
async function helperIgnoresUnrelatedWaiters() {
  const holder = await rawClient(), waiter = await rawClient(), bystander = await rawClient();
  const key = 917_000 + Math.floor(Math.random() * 1000);
  await holder.query("select pg_advisory_lock($1)", [key]);
  const waiting = waiter.query("select pg_advisory_lock($1)", [key]).catch(() => {});
  const bystanderPid = await pidOf(bystander); // holds nothing
  const holderPid = await pidOf(holder);
  const sawHolder = await waitForBlockedBy(holderPid, 3_000);
  const sawBystander = await waitForBlockedBy(bystanderPid, 1_000);
  check(sawHolder && !sawBystander, "helper: detects a waiter blocked by the named holder, ignores lock waiters blocked by anyone else", { sawHolder, sawBystander });
  await holder.query("select pg_advisory_unlock($1)", [key]);
  await waiting; await waiter.query("select pg_advisory_unlock_all()");
  for (const c of [holder, waiter, bystander]) await c.end();
}

const SELECTORS = new Set(["r4", "r5", "live", "helper", "r4-serializable"]);

async function main() {
  const only = process.argv[2];
  if (only !== undefined && !SELECTORS.has(only)) {
    console.error(`unknown selector "${only}"; expected one of: ${[...SELECTORS].join(", ")}`);
    process.exit(2);
  }
  await setup();
  if (!only || only === "helper") await helperIgnoresUnrelatedWaiters();
  if (only === "r4-serializable") {
    // This run must really have a non-default default, or it proves nothing.
    const iso = (await pool.query("show default_transaction_isolation")).rows[0].default_transaction_isolation;
    check(iso === "serializable", "R4 rerun: database default isolation is SERIALIZABLE for this run", iso);
  }
  if (!only || only === "r4" || only === "r4-serializable") {
    await r4HeldMessage(true);
    await r4HeldMessage(false);
    await r4HeldHandoff(true);
    await r4HeldHandoff(false);
    await r4ParallelStress();
  }
  if (!only || only === "r5") {
    await r5OrderedCommit(false);
    await r5OrderedCommit(true);
    await r5TailerStress();
  }
  if (!only || only === "live") {
    await liveMixedTraffic();
    await liveAbandonedWriter();
  }
  if (!only) {
    // Mandatory: R4 again in a child whose sessions default to SERIALIZABLE.
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("options", "-c default_transaction_isolation=serializable");
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "r4-serializable"], {
      env: { ...process.env, DATABASE_URL: url.href }, encoding: "utf8", timeout: 150_000,
    });
    for (const line of (child.stdout ?? "").split("\n").filter((l) => /^(ok|FAIL) /.test(l))) {
      console.log(line.replace(/^(ok  |FAIL) /, "$1 [serializable] "));
      if (line.startsWith("FAIL")) failures += 1;
    }
    check(child.status === 0, "R4 rerun under SERIALIZABLE default completed", { status: child.status, stderr: (child.stderr ?? "").slice(0, 200) });
  }
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
