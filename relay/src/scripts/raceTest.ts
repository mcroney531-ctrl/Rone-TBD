/**
 * Transactional regression tests for R4 (idempotency claim) and R5 (event
 * cursor). Runs against a real Postgres (DATABASE_URL), never production:
 * it refuses to run unless RELAY_RACE_TEST=1 is set, and it creates its own
 * agents and projects with a random prefix.
 *
 * Each case is written to fail on the pre-fix code, so a pass means the fix
 * is what changed the outcome, not a test too weak to notice.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://... node dist/scripts/raceTest.js
 */
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../db.js";
import { hashPayload } from "../idempotency.js";
import { recordEvent, ensureProject } from "../projects.js";
import { sendMessage } from "../tools/sendMessage.js";
import { publishHandoff } from "../tools/handoffs.js";
import { updateProjectState, getProjectState } from "../tools/projectState.js";
import { listEvents } from "../tools/events.js";
import type { AuthenticatedAgent } from "../auth.js";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and point DATABASE_URL at a throwaway database");
  process.exit(2);
}

const run = Math.random().toString(36).slice(2, 8);
const A = `race-a-${run}`;
const B = `race-b-${run}`;
const caller = (agentId: string): AuthenticatedAgent => ({ agentId, displayName: agentId, kind: "other", credentialId: "race-test" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(cond: boolean, label: string, detail?: unknown) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures += 1;
}

async function settle<T>(ps: Promise<T>[]) {
  const results = await Promise.allSettled(ps);
  return {
    values: results.flatMap((r) => (r.status === "fulfilled" ? [r.value as Awaited<T>] : [])),
    errors: results.flatMap((r) => (r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : [])),
  };
}

async function setup() {
  for (const id of [A, B]) {
    await pool.query(`insert into agents (agent_id, display_name, kind) values ($1, $1, 'other') on conflict do nothing`, [id]);
  }
}

// ---------- R4: idempotency ----------

/** A competing transaction inserts the same key and stays open; sendMessage must wait and replay, not error. */
async function r4HeldCompetitor() {
  const project = `race-${run}-r4held`;
  const input = { project_id: project, to_agent_id: B, body: { text: "claim" }, idempotency_key: `k-held-${run}` };
  await withTransaction(async (c) => ensureProject(c, project));

  const competitor = pool.connect().then(async (c: PoolClient) => {
    try {
      await c.query("begin");
      await c.query(
        `insert into messages (message_id, idempotency_key, request_hash, project_id, thread_id, from_agent_id, to_agent_id, broadcast, body)
         values ('held-${run}', $1, $2, $3, 'held-${run}', $4, $5, false, $6)`,
        [input.idempotency_key, hashPayload(input), project, A, B, JSON.stringify(input.body)]
      );
      await c.query(`insert into message_receipts (message_id, agent_id) values ('held-${run}', $1)`, [B]);
      await c.query("select pg_sleep(0.8)");
      await c.query("commit");
    } finally {
      c.release();
    }
  });
  await sleep(150); // let the competitor's insert land first
  const { values, errors } = await settle([sendMessage(caller(A), input)]);
  await competitor;
  check(errors.length === 0, "R4 held competitor: concurrent same-key send returns instead of erroring", errors);
  check(values[0]?.replayed === true && values[0]?.message_id === `held-${run}`, "R4 held competitor: it replays the committed row", values[0]);
}

async function r4Parallel(sameBody: boolean, label: string) {
  const project = `race-${run}-r4${sameBody ? "same" : "diff"}`;
  const key = `k-par-${sameBody}-${run}`;
  const calls = Array.from({ length: 20 }, (_, i) =>
    sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { text: sameBody ? "same" : `v${i}` }, idempotency_key: key })
  );
  const { values, errors } = await settle(calls);
  const rows = await pool.query(`select message_id from messages where from_agent_id = $1 and idempotency_key = $2`, [A, key]);
  const receipts = await pool.query(`select count(*)::int n from message_receipts r join messages m using (message_id) where m.idempotency_key = $1 and m.from_agent_id = $2`, [key, A]);
  const events = await pool.query(`select count(*)::int n from events where project_id = $1 and kind = 'message.sent'`, [project]);
  const uniqueViolations = errors.filter((e) => /duplicate key|unique/i.test(e));
  check(rows.rowCount === 1 && receipts.rows[0].n === 1 && events.rows[0].n === 1, `${label}: exactly one message, receipt and event`, { rows: rows.rowCount, receipts: receipts.rows[0].n, events: events.rows[0].n });
  check(uniqueViolations.length === 0, `${label}: no raw unique-violation errors`, uniqueViolations.length);
  if (sameBody) {
    check(values.filter((v) => v.replayed === false).length === 1 && values.filter((v) => v.replayed === true).length === 19 && errors.length === 0, `${label}: 1 original + 19 replays`, { values: values.length, errors: errors.length });
  } else {
    check(values.length === 1 && errors.filter((e) => e === "idempotency_conflict").length === 19, `${label}: 1 success + 19 idempotency_conflict`, { values: values.length, errors: errors.slice(0, 3) });
  }
}

async function r4Handoffs() {
  const project = `race-${run}-r4handoff`;
  const key = `k-handoff-${run}`;
  const same = Array.from({ length: 20 }, () => publishHandoff(caller(A), { project_id: project, objective: "same", idempotency_key: key }));
  const s = await settle(same);
  const rows = await pool.query(`select 1 from handoffs where from_agent_id = $1 and idempotency_key = $2`, [A, key]);
  check(rows.rowCount === 1 && s.errors.length === 0 && s.values.filter((v) => v.replayed).length === 19, "R4 handoffs same payload: 1 row, 19 replays, 0 errors", { rows: rows.rowCount, errors: s.errors.slice(0, 2) });
  const key2 = `k-handoff2-${run}`;
  const diff = Array.from({ length: 20 }, (_, i) => publishHandoff(caller(A), { project_id: project, objective: `v${i}`, idempotency_key: key2 }));
  const d = await settle(diff);
  check(d.values.length === 1 && d.errors.filter((e) => e === "idempotency_conflict").length === 19, "R4 handoffs different payloads: 1 success, 19 idempotency_conflict", { values: d.values.length, errors: d.errors.slice(0, 2) });
}

// ---------- R5: event cursor ----------

/** Writers hold their transaction open after inserting an event; a tailer must still see every committed event. */
async function r5Tailer() {
  const project = `race-${run}-r5`;
  await withTransaction(async (c) => ensureProject(c, project));
  const seen = new Set<string>();
  let cursor = 0;
  let stop = false;
  const tailer = (async () => {
    while (!stop) {
      const { events } = await listEvents({ project_id: project, since_seq: cursor, limit: 500 });
      for (const e of events) { seen.add(e.event_id); cursor = Math.max(cursor, e.seq); }
      await sleep(20);
    }
  })();
  const writers = Array.from({ length: 8 }, async (_, w) => {
    for (let i = 0; i < 6; i++) {
      await withTransaction(async (c) => {
        await recordEvent(c, project, A, "race.test", { w, i });
        await c.query("select pg_sleep($1)", [Math.random() * 0.5]);
      });
    }
  });
  await Promise.all(writers);
  await sleep(200);
  // final drain from the tailer's own cursor, never from 0: a skip must stay a skip
  const { events } = await listEvents({ project_id: project, since_seq: cursor, limit: 500 });
  for (const e of events) seen.add(e.event_id);
  stop = true;
  await tailer;
  const all = await pool.query(`select event_id from events where project_id = $1`, [project]);
  const missed = all.rows.filter((r) => !seen.has(r.event_id)).length;
  check(missed === 0, "R5 tailer sees every committed event (48 writes, 8 writers, held transactions)", { committed: all.rowCount, missed });
}

/** Every writer path goes through the database trigger, including raw SQL that bypasses recordEvent. */
async function r5RawInsertCovered() {
  const project = `race-${run}-r5raw`;
  await withTransaction(async (c) => ensureProject(c, project));
  const trig = await pool.query(`select 1 from pg_trigger where tgname = 'events_commit_order' and not tgisinternal`);
  check(trig.rowCount === 1, "R5 commit-order trigger installed on events");
  // A raw insert, as an admin script or manual SQL would do, must hold the lock afterwards.
  const held = await withTransaction(async (c) => {
    await c.query(`insert into events (project_id, actor_agent_id, kind) values ($1, $2, 'raw.admin')`, [project, A]);
    const r = await c.query(`select count(*)::int n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted`);
    return r.rows[0].n;
  });
  check(held >= 1, "R5 raw SQL insert into events takes the advisory lock (trigger, not app code)", { advisory_locks_held: held });
}

/** project_state row locks are taken before the event lock everywhere; mixed traffic must not deadlock. */
async function r5DeadlockProbe() {
  const project = `race-${run}-r5dl`;
  await withTransaction(async (c) => ensureProject(c, project));
  const deadline = Date.now() + 10_000;
  const errors: string[] = [];
  const stateWriter = async (who: string) => {
    while (Date.now() < deadline) {
      const s = await getProjectState({ project_id: project });
      try { await updateProjectState(caller(who), { project_id: project, expected_version: Number(s.version), patch: { phase: `${who}-${Date.now()}` } }); }
      catch (e) { errors.push(String((e as Error).message)); }
    }
  };
  const messenger = async (i: number) => {
    let n = 0;
    while (Date.now() < deadline) {
      try { await sendMessage(caller(A), { project_id: project, to_agent_id: B, body: { n }, idempotency_key: `dl-${run}-${i}-${n++}` }); }
      catch (e) { errors.push(String((e as Error).message)); }
    }
  };
  await Promise.all([stateWriter(A), stateWriter(B), messenger(1), messenger(2)]);
  check(errors.filter((e) => /deadlock/i.test(e)).length === 0 && errors.length === 0, "R5 deadlock probe: 10s of mixed project_state + send_message traffic, no errors", errors.slice(0, 3));
}

async function main() {
  await setup();
  const only = process.argv[2];
  if (!only || only === "r4") {
    await r4HeldCompetitor();
    await r4Parallel(true, "R4 parallel same payload");
    await r4Parallel(false, "R4 parallel different payloads");
    await r4Handoffs();
  }
  if (!only || only === "r5") {
    await r5Tailer();
    await r5RawInsertCovered();
    await r5DeadlockProbe();
  }
  await pool.end();
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});
