/**
 * Database connection-failure and outcome-classification regression (hotfix + R4/R5). Each case runs in a child process,
 * because the bug being tested is the process dying. Throwaway database only.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://.../throwaway node dist/scripts/pgErrorTest.js
 *
 * Every case checks, in the child, that the process survived, that queries and
 * transactions still work afterwards, that the client was released exactly once
 * (pg throws on a double release), and that the dead client is not back in the pool.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and a throwaway DATABASE_URL");
  process.exit(2);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function admin<T>(f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return await f(c); } finally { await c.end(); }
}

/** Terminates a backend and fails unless Postgres says it did. */
async function terminate(pid: number) {
  const ok = await admin(async (c) => (await c.query("select pg_terminate_backend($1) as ok", [pid])).rows[0].ok);
  if (ok !== true) throw new Error(`pg_terminate_backend(${pid}) returned ${ok}`);
}

/** Waits (bounded) until a backend is gone from pg_stat_activity. */
async function waitGone(pid: number) {
  for (let i = 0; i < 200; i++) {
    const n = await admin(async (c) => (await c.query("select count(*)::int n from pg_stat_activity where pid = $1", [pid])).rows[0].n);
    if (n === 0) return;
    await sleep(25);
  }
  throw new Error(`backend ${pid} still present`);
}

/** Waits (bounded) until the client has seen its connection fail. */
async function waitClientError(c: pg.PoolClient) {
  const anyC = c as any;
  for (let i = 0; i < 200; i++) {
    if (anyC._ending || anyC._connectionError || anyC.connection?.stream?.destroyed) return;
    await sleep(25);
  }
  throw new Error("client never observed the terminated connection");
}

/** Waits (bounded) until a backend is blocked on a lock (or idle-waiting inside a query). */
async function waitActive(pid: number, state: string) {
  for (let i = 0; i < 400; i++) {
    const r = await admin(async (c) => (await c.query("select state, wait_event_type from pg_stat_activity where pid = $1", [pid])).rows[0]);
    if (r && (r.wait_event_type === state || r.state === state)) return;
    await sleep(25);
  }
  throw new Error(`backend ${pid} never reached ${state}`);
}

async function child(name: string) {
  const { pool, withTransaction } = await import("../db.js");
  const out: Record<string, unknown> = {};
  let calls = 0;
  const { toErrorBody } = await import("../mcpServer.js");
  const capture = async (f: () => Promise<unknown>) => {
    try { out.value = await f(); out.result = "resolved"; }
    catch (e) {
      const err = e as any;
      out.body = toErrorBody(err); // what a tool caller would receive
      out.result = "rejected"; out.error = err.message; out.code = err.code ?? null;
      out.committed = err.committed; out.reason = err.reason;
      out.causeMessage = err.cause?.message ?? null; out.causeCode = err.cause?.code ?? null;
    }
  };

  if (name === "idle-in-transaction") {
    // Backend dies between queries, while the transaction is open and idle.
    let pid = 0;
    await capture(() => withTransaction(async (c) => {
      calls++;
      pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
      await terminate(pid);
      await waitGone(pid);
      await waitClientError(c);
      await c.query("select 1");
    }));
    out.pidGone = pid;
  } else if (name === "original-error-preserved") {
    // fn fails for its own reason after the connection is gone: the caller sees fn's error.
    const mine = new Error("original failure");
    await capture(() => withTransaction(async (c) => {
      calls++;
      const pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
      await terminate(pid);
      await waitGone(pid);
      await waitClientError(c);
      throw mine;
    }).catch((e) => { out.identity = e === mine; throw e; }));
  } else if (name === "rollback-rejects") {
    // ROLLBACK itself fails on a healthy connection: fn's error survives, the client is destroyed.
    const mine = new Error("original failure");
    let target: any;
    await capture(() => withTransaction(async (c) => {
      calls++;
      target = c;
      const realQuery = c.query.bind(c);
      (c as any).query = (q: any, ...rest: any[]) => q === "ROLLBACK" ? Promise.reject(new Error("forced rollback failure")) : realQuery(q, ...rest);
      throw mine;
    }).catch((e) => { out.identity = e === mine; throw e; }));
    out.destroyedClientEnded = target?._ending === true;
  } else if (name === "checkout-gap") {
    // A connection error emitted while the client is being handed out, before the
    // caller can attach anything (the window a per-transaction listener misses). The
    // injected event doesn't break the socket, so the transaction itself may succeed; what
    // matters is that the process survives and the client is discarded, not reused.
    let gapClient: unknown;
    // queueMicrotask at acquire runs after pg-pool has handed the client over (its idle
    // listener removed) and before the awaiting caller resumes: exactly the gap.
    pool.once("acquire", (c) => { gapClient = c; queueMicrotask(() => c.emit("error", new Error("injected checkout-gap error"))); });
    await capture(() => withTransaction(async (c) => {
      calls++;
      await sleep(50);
      return (await c.query("select 1 as ok")).rows[0].ok;
    }));
    const next = await pool.connect();
    out.reused = next === gapClient;
    next.release();
  } else if (name === "first-error-surfaced") {
    // The connection error, not pg's later "not queryable", reaches the caller; later events don't overwrite it.
    const first = new Error("first connection error");
    await capture(() => withTransaction(async (c) => {
      calls++;
      // Each step is recorded, so the check can't pass when an emit throws instead (no listener).
      c.emit("error", first);
      c.emit("error", new Error("second connection error"));
      out.emitted = 2;
      (c as any)._queryable = false;
      out.queried = true;
      await c.query("select 1");
    }).catch((e) => { out.identity = e === first || e?.cause === first; throw e; }));
  } else if (name === "killed-mid-query") {
    let pid = 0;
    await capture(() => withTransaction(async (c) => {
      calls++;
      pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
      const q = c.query("select pg_sleep(30)");
      q.catch(() => {}); // rejection is awaited below; don't let it count as unhandled meanwhile
      await waitActive(pid, "Timeout");
      await terminate(pid);
      await q;
    }));
  } else if (name === "killed-during-commit") {
    // A deferred constraint trigger stalls COMMIT; the backend is killed while COMMIT is in flight.
    await admin(async (c) => {
      await c.query("drop table if exists hf_commit_probe");
      await c.query("create table hf_commit_probe (id int)");
      await c.query("create or replace function hf_stall() returns trigger language plpgsql as $$ begin perform pg_sleep(30); return null; end $$");
      await c.query("create constraint trigger hf_stall after insert on hf_commit_probe deferrable initially deferred for each row execute function hf_stall()");
    });
    let pid = 0;
    const p = capture(() => withTransaction(async (c) => {
      calls++;
      pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
      await c.query("insert into hf_commit_probe values (1)");
      return "committed?";
    }));
    while (!pid) await sleep(10);
    await waitActive(pid, "Timeout");
    await terminate(pid);
    await p;
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_commit_probe")).rows[0].n);
    await admin(async (c) => { await c.query("drop table hf_commit_probe"); await c.query("drop function hf_stall()"); });
  } else if (name === "commit-acked-then-lost") {
    // COMMIT is acknowledged, then the connection fails before the caller resumes. The
    // write is durable, so success is the correct answer; the client must still be discarded.
    await admin(async (c) => { await c.query("drop table if exists hf_ack"); await c.query("create table hf_ack (id int)"); });
    let ackClient: any;
    await capture(() => withTransaction(async (c) => {
      calls++;
      ackClient = c;
      const realQuery = c.query.bind(c);
      (c as any).query = async (q: any, ...rest: any[]) => {
        const r = await realQuery(q, ...rest);
        if (q === "COMMIT") c.emit("error", new Error("injected loss after COMMIT acknowledged"));
        return r;
      };
      await c.query("insert into hf_ack values (1)");
      return "ok";
    }));
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_ack")).rows[0].n);
    const next = await pool.connect();
    out.reused = next === ackClient;
    next.release();
    await admin(async (c) => c.query("drop table hf_ack"));
  } else if (name === "idle-in-tx-timeout") {
    // A real idle-in-transaction timeout (25P03) between queries: definitely not committed.
    await admin(async (c) => { await c.query("drop table if exists hf_idle"); await c.query("create table hf_idle (id int)"); });
    await capture(() => withTransaction(async (c) => {
      calls++;
      await c.query("insert into hf_idle values (1)");
      await waitClientError(c); // Postgres ends the session after RELAY_IDLE_IN_TX_TIMEOUT_MS
      await c.query("select 1");
    }));
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_idle")).rows[0].n);
    await admin(async (c) => c.query("drop table hf_idle"));
  } else if (name === "socket-reset") {
    // A transport failure (ECONNRESET on the socket) between queries: definitely not committed.
    await admin(async (c) => { await c.query("drop table if exists hf_reset"); await c.query("create table hf_reset (id int)"); });
    await capture(() => withTransaction(async (c) => {
      calls++;
      await c.query("insert into hf_reset values (1)");
      const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" });
      (c as any).connection.stream.destroy(reset);
      await waitClientError(c);
      await c.query("select 1");
    }));
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_reset")).rows[0].n);
    await admin(async (c) => c.query("drop table hf_reset"));
  } else if (name === "dead-before-commit") {
    // The connection is known dead when fn returns: COMMIT can't be sent, so not committed, not "unknown".
    await admin(async (c) => { await c.query("drop table if exists hf_dead"); await c.query("create table hf_dead (id int)"); });
    await capture(() => withTransaction(async (c) => {
      calls++;
      const pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
      await c.query("insert into hf_dead values (1)");
      await terminate(pid);
      await waitGone(pid);
      await waitClientError(c);
      // Spy: record whether withTransaction tries to send COMMIT on the dead connection.
      const realQuery = c.query.bind(c);
      (c as any).query = (q: any, ...rest: any[]) => { if (q === "COMMIT") out.commitSent = true; return realQuery(q, ...rest); };
      return "returned normally";
    }));
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_dead")).rows[0].n);
    await admin(async (c) => c.query("drop table hf_dead"));
  } else if (name === "checkout-rejected") {
    // The pool can't open a connection at all (server refusing): the caller gets
    // retryable_not_committed naming the real cause, not "pool_acquire_timeout", and fn never runs.
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
    (pool as any).connect = () => Promise.reject(refused);
    await capture(() => withTransaction(async () => { calls++; }));
    delete (pool as any).connect;
  } else if (name === "coded-app-error-not-connection") {
    // A coded, non-connection error whose text mentions "not queryable" is not a lost connection.
    await capture(() => withTransaction(async () => {
      calls++;
      throw Object.assign(new Error('new row violates check constraint "not queryable"'), { code: "23514" });
    }));
  } else if (name === "commit-rolled-back") {
    // fn swallows an SQL error, so Postgres answers COMMIT with ROLLBACK: nothing was written.
    await admin(async (c) => { await c.query("drop table if exists hf_rb"); await c.query("create table hf_rb (id int)"); });
    await capture(() => withTransaction(async (c) => {
      calls++;
      await c.query("insert into hf_rb values (1)");
      try { await c.query("select 1/0"); } catch { /* swallowed on purpose */ }
      return "looked fine";
    }));
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_rb")).rows[0].n);
    await admin(async (c) => c.query("drop table hf_rb"));
  } else if (name === "lock-timeout-not-committed") {
    // A definitely-failed write: lock timeout before COMMIT. committed=false, nothing written.
    await admin(async (c) => { await c.query("drop table if exists hf_lock"); await c.query("create table hf_lock (id text primary key, v int)"); await c.query("insert into hf_lock values ('locked', 0)"); });
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
    await holder.query("begin"); await holder.query("update hf_lock set v = v + 1 where id = 'locked'");
    await capture(() => withTransaction(async (c) => { calls++; await c.query("insert into hf_lock values ('lt-row', 1)"); await c.query("update hf_lock set v = v + 1 where id = 'locked'"); }));
    await holder.query("rollback"); await holder.end();
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n from hf_lock where id = 'lt-row'")).rows[0].n);
    await admin(async (c) => c.query("drop table hf_lock"));
  } else if (name === "app-error-unchanged") {
    const mine = new Error("idempotency_conflict");
    await capture(() => withTransaction(async () => { calls++; throw mine; }).catch((e) => { out.identity = e === mine; throw e; }));
  } else if (name === "pool-query-killed") {
    // Standalone pool.query (no transaction) killed mid-query.
    // The query's own outcome is recorded separately from the termination, so a failing
    // terminate() can't stand in for the query rejecting. The tool-facing body is checked too.
    const { toErrorBody } = await import("../mcpServer.js");
    const pid = (await pool.query("select pg_backend_pid() as p")).rows[0].p;
    const q = pool.query("select pg_sleep(30), pg_backend_pid()").then(
      () => { out.queryResult = "resolved"; },
      (e) => { out.queryResult = "rejected"; out.queryCode = e?.code ?? null; out.body = toErrorBody(e); });
    try { await waitActive(pid, "Timeout"); await terminate(pid); out.terminated = true; }
    catch (e) { out.terminated = false; out.terminateError = (e as Error).message; }
    await q;
  } else if (name === "idle-pooled-client") {
    const pid = (await pool.query("select pg_backend_pid() as p")).rows[0].p;
    await terminate(pid);
    await waitGone(pid);
    for (let i = 0; i < 200 && pool.totalCount > 0; i++) await sleep(25);
    out.emptied = pool.totalCount === 0; // the dead idle client was removed before recovery is checked
    out.result = "survived";
  } else if (name === "ordinary") {
    // Normal commit and rollback are unchanged, and nothing accumulates over many transactions.
    await admin(async (c) => { await c.query("drop table if exists hf_ord"); await c.query("create table hf_ord (id int)"); });
    for (let i = 0; i < 200; i++) await withTransaction(async (c) => { await c.query("insert into hf_ord values ($1)", [i]); });
    let rolledBack = 0;
    for (let i = 0; i < 50; i++) {
      try { await withTransaction(async (c) => { await c.query("insert into hf_ord values (-1)"); throw new Error("app"); }); }
      catch (e) { if ((e as Error).message === "app") rolledBack++; }
    }
    out.rows = await admin(async (c) => (await c.query("select count(*)::int n, count(*) filter (where id = -1)::int neg from hf_ord")).rows[0]);
    out.rolledBack = rolledBack;
    const c = await pool.connect();
    out.listeners = c.listenerCount("error");
    c.release();
    await admin(async (c2) => c2.query("drop table hf_ord"));
  }

  out.calls = calls;
  // A dead client must not be handed out again: everything idle in the pool must answer.
  out.after = (await pool.query("select 1 as ok")).rows[0].ok;
  out.txAfter = await withTransaction(async (c) => (await c.query("select 2 as ok")).rows[0].ok);
  out.total = pool.totalCount;
  out.idle = pool.idleCount;
  out.waiting = pool.waitingCount;
  console.log("RESULT " + JSON.stringify(out));
  await pool.end();
}

function parent() {
  let failures = 0;
  const check = (ok: boolean, label: string, detail?: unknown) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined && !ok ? "  " + JSON.stringify(detail).slice(0, 400) : ""}`);
    if (!ok) failures++;
  };
  const self = fileURLToPath(import.meta.url);
  const run = (name: string, extraEnv: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [self, "child", name], { env: { ...process.env, RELAY_LOCK_TIMEOUT_MS: "800", ...extraEnv }, encoding: "utf8", timeout: 60_000 });
    const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("RESULT "));
    const stderr = (r.stderr ?? "");
    return { status: r.status, res: line ? JSON.parse(line.slice(7)) : null, stderr: stderr.slice(0, 300), doubleRelease: /Release called on client which has already been released/.test(stderr) };
  };
  // Process survived, pool healthy afterwards, no double release, nothing left waiting.
  const healthy = (x: ReturnType<typeof run>) =>
    x.status === 0 && !x.doubleRelease && !/already been released/.test(String(x.res?.error ?? "")) && x.res?.after === 1 && x.res?.txAfter === 2 && x.res?.waiting === 0 && x.res?.total === x.res?.idle;

  const a = run("idle-in-transaction");
  check(healthy(a) && a.res.result === "rejected" && a.res.calls === 1, "killed between queries: request fails once, process survives, pool healthy", a);
  check(a.res?.code === "retryable_not_committed" && a.res?.committed === false && /terminat/i.test(a.res?.causeMessage ?? "") && !/not queryable/.test(a.res?.causeMessage ?? ""),
    "killed between queries: retryable_not_committed, caused by the connection error, not 'not queryable'", a.res);

  const b = run("original-error-preserved");
  check(healthy(b) && b.res.error === "original failure" && b.res.identity === true && b.res.calls === 1, "fn's own error is preserved (same object) when the connection is already gone", b);

  const r = run("rollback-rejects");
  check(healthy(r) && r.res.identity === true && r.res.destroyedClientEnded === true, "ROLLBACK rejects: fn's error survives, the client is destroyed, not reused", r);

  const g = run("checkout-gap");
  check(healthy(g) && g.res.calls === 1 && g.res.reused === false, "error during checkout: no crash, callback once, client discarded", g);

  const f = run("first-error-surfaced");
  check(healthy(f) && f.res.emitted === 2 && f.res.queried === true && f.res.identity === true, "first connection error reaches the caller; a later one doesn't overwrite it", f);

  const k = run("killed-mid-query");
  check(healthy(k) && k.res.code === "retryable_not_committed" && k.res.committed === false && k.res.causeCode === "57P01" && k.res.calls === 1,
    "killed mid-query: retryable_not_committed caused by 57P01, callback once, pool healthy", k);

  const m = run("killed-during-commit");
  check(healthy(m) && m.res.code === "outcome_unknown" && m.res.committed === "unknown" && m.res.calls === 1 && m.res.rows === 0
    && m.res.body?.error === "outcome_unknown" && m.res.body?.committed === "unknown" && /otherwise re-read/.test(m.res.body?.hint ?? ""),
    "killed during COMMIT: outcome_unknown (not 'failed'), callback once, no retry; tool body says unknown with a tool-neutral hint", m);

  const notCommitted = (x: ReturnType<typeof run>) => x.res?.code === "retryable_not_committed" && x.res?.committed === false
    && x.res?.body?.error === "retryable_not_committed" && x.res?.body?.committed === false && x.res?.calls === 1 && x.res?.rows === 0;
  const it = run("idle-in-tx-timeout", { RELAY_IDLE_IN_TX_TIMEOUT_MS: "300" });
  check(healthy(it) && notCommitted(it) && it.res.causeCode === "25P03" && it.res.reason === "25P03",
    "idle-in-transaction timeout (25P03): retryable_not_committed with reason 25P03, nothing written", it);
  const sr = run("socket-reset");
  check(healthy(sr) && notCommitted(sr) && sr.res.causeCode === "ECONNRESET" && sr.res.reason === "ECONNRESET",
    "socket reset (ECONNRESET): retryable_not_committed with reason ECONNRESET, nothing written", sr);
  const dbc = run("dead-before-commit");
  check(healthy(dbc) && notCommitted(dbc) && dbc.res.causeCode === "57P01" && dbc.res.commitSent !== true,
    "connection known dead before COMMIT: retryable_not_committed, not outcome_unknown; nothing written", dbc);
  const cr = run("checkout-rejected");
  check(cr.status === 0 && cr.res?.code === "retryable_not_committed" && cr.res?.committed === false && cr.res?.reason === "ECONNREFUSED" && cr.res?.calls === 0,
    "checkout fails (connection refused): retryable_not_committed naming ECONNREFUSED, not pool_acquire_timeout; fn never ran", cr);
  const ce = run("coded-app-error-not-connection");
  check(healthy(ce) && ce.res.code === "23514" && ce.res.committed === undefined && ce.res.body?.error !== "retryable_not_committed",
    "a coded constraint error mentioning 'not queryable' passes through unchanged (not classified as a lost connection)", ce);
  const crb = run("commit-rolled-back");
  check(healthy(crb) && notCommitted(crb) && crb.res.reason === "commit_rolled_back",
    "COMMIT answered with ROLLBACK (fn swallowed an SQL error): retryable_not_committed, nothing written", crb);

  const ack = run("commit-acked-then-lost");
  check(healthy(ack) && ack.res.result === "resolved" && ack.res.value === "ok" && ack.res.rows === 1 && ack.res.calls === 1 && ack.res.reused === false, "COMMIT acknowledged then connection lost: success (it committed), client discarded", ack);

  const q = run("pool-query-killed");
  check(healthy(q) && q.res.terminated === true && q.res.queryResult === "rejected" && q.res.queryCode === "57P01" && q.res.body?.error === "retryable_not_committed" && q.res.body?.committed === false,
    "standalone pool.query killed mid-query: the query itself rejects with 57P01, tool body says not committed", q);

  const lt = run("lock-timeout-not-committed");
  check(healthy(lt) && lt.res.code === "retryable_not_committed" && lt.res.committed === false && lt.res.causeCode === "55P03" && lt.res.rows === 0 && lt.res.calls === 1,
    "lock timeout before COMMIT: retryable_not_committed, committed=false, nothing written, callback once", lt);

  const ae = run("app-error-unchanged");
  check(healthy(ae) && ae.res.identity === true && ae.res.error === "idempotency_conflict" && ae.res.committed === undefined, "application errors pass through unchanged (same object)", ae);

  const c = run("idle-pooled-client");
  check(healthy(c) && c.res.result === "survived" && c.res.emptied === true, "idle pooled client killed: process survives, pool recovers", c);

  const o = run("ordinary");
  check(healthy(o) && o.res.rows?.n === 200 && o.res.rows?.neg === 0 && o.res.rolledBack === 50, "ordinary commit and rollback unchanged over 250 transactions", o);
  check(o.res?.listeners !== undefined && o.res.listeners === 1, "exactly one error listener on a checked-out client (the permanent one), none accumulated", o.res);

  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[2] === "child") child(process.argv[3]).catch((e) => { console.error(e); process.exit(3); });
else parent();
