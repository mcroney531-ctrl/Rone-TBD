/**
 * Database connection-failure regression (hotfix). Each case runs in a child process,
 * because the bug being tested is the process dying. Throwaway database only.
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://.../throwaway node dist/scripts/pgErrorTest.js
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and a throwaway DATABASE_URL");
  process.exit(2);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function terminate(pid: number) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query("select pg_terminate_backend($1)", [pid]);
  await admin.end();
}

async function child(name: string) {
  const { pool, withTransaction } = await import("../db.js");
  const out: Record<string, unknown> = {};
  if (name === "idle-in-transaction") {
    // Backend dies while the transaction is open and no query is running.
    try {
      await withTransaction(async (c) => {
        const pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
        await terminate(pid);
        await sleep(500);
        await c.query("select 1");
      });
      out.result = "no error";
    } catch (e) { out.result = "rejected"; out.error = (e as Error).message.slice(0, 80); }
  } else if (name === "original-error-preserved") {
    // The callback fails after the connection is gone; the caller must see the callback's error, not ROLLBACK's.
    try {
      await withTransaction(async (c) => {
        const pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
        await terminate(pid);
        await sleep(500);
        throw new Error("original failure");
      });
    } catch (e) { out.error = (e as Error).message; }
  } else if (name === "idle-pooled-client") {
    // A pooled, idle (not checked out) client loses its connection.
    const pid = (await pool.query("select pg_backend_pid() as p")).rows[0].p;
    await terminate(pid);
    await sleep(500);
    out.result = "survived";
  }
  if (name === "killed-mid-query") {
    // Backend killed while a query is running: the query rejects, and the client must not go back to the pool.
    try {
      await withTransaction(async (c) => {
        const pid = (await c.query("select pg_backend_pid() as p")).rows[0].p;
        setTimeout(() => { terminate(pid).catch(() => {}); }, 300);
        await c.query("select pg_sleep(5)");
      });
      out.result = "no error";
    } catch (e) { out.result = "rejected"; out.idleRightAfter = pool.idleCount; }
    const errs: string[] = [];
    for (let i = 0; i < 5; i++) { try { await pool.query("select 1"); } catch (e) { errs.push((e as Error).message.slice(0, 50)); } }
    out.immediateErrors = errs;
  } else if (name === "lock-timeout-not-committed") {
    // A definitely-failed write: lock timeout before COMMIT. Must say committed=false and leave no row.
    await pool.query("create table if not exists outcome_probe (id text primary key, v int)");
    await pool.query("insert into outcome_probe values ('locked', 0) on conflict do nothing");
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
    await holder.query("begin"); await holder.query("update outcome_probe set v = v + 1 where id = 'locked'");
    let calls = 0;
    try {
      await withTransaction(async (c) => { calls++; await c.query("insert into outcome_probe values ('lt-row', 1)"); await c.query("update outcome_probe set v = v + 1 where id = 'locked'"); });
    } catch (e: any) { out.code = e.code ?? e.message; out.committed = e.committed; out.reason = e.reason; }
    await holder.query("rollback"); await holder.end();
    out.rowExists = ((await pool.query("select 1 from outcome_probe where id = 'lt-row'")).rowCount ?? 0) > 0;
    out.calls = calls;
  } else if (name === "lost-during-commit") {
    // An ambiguous write: the connection dies while COMMIT is in flight (a deferred trigger stalls COMMIT).
    await pool.query("create table if not exists outcome_probe (id text primary key, v int)");
    await pool.query(`create or replace function outcome_stall() returns trigger language plpgsql as $$ begin perform pg_sleep(3); return null; end $$`);
    await pool.query("drop trigger if exists outcome_stall on outcome_probe");
    await pool.query("create constraint trigger outcome_stall after insert on outcome_probe deferrable initially deferred for each row execute function outcome_stall()");
    let calls = 0; let pid = 0;
    const killer = (async () => { while (!pid) await sleep(20); await sleep(800); await terminate(pid); })();
    try {
      await withTransaction(async (c) => { calls++; pid = (await c.query("select pg_backend_pid() as p")).rows[0].p; await c.query("insert into outcome_probe values ('commit-row', 1)"); });
      out.code = "no error";
    } catch (e: any) { out.code = e.code ?? e.message; out.committed = e.committed; out.idleRightAfter = pool.idleCount; }
    await killer;
    await pool.query("drop trigger if exists outcome_stall on outcome_probe");
    out.calls = calls;
  } else if (name === "app-error-unchanged") {
    // Errors that aren't contention or connection failures pass through untouched.
    try { await withTransaction(async () => { throw new Error("idempotency_conflict"); }); }
    catch (e: any) { out.message = e.message; out.isDbError = e.constructor?.name === "RelayDbError"; }
  }
  // In every case the process must still serve requests, and transactions must still work.
  out.after = (await pool.query("select 1 as ok")).rows[0].ok;
  out.txAfter = await withTransaction(async (c) => (await c.query("select 2 as ok")).rows[0].ok);
  out.poolTotal = pool.totalCount;
  console.log("RESULT " + JSON.stringify(out));
  await pool.end();
}

function parent() {
  let failures = 0;
  const check = (ok: boolean, label: string, detail?: unknown) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 200) : ""}`);
    if (!ok) failures++;
  };
  const self = fileURLToPath(import.meta.url);
  const run = (name: string) => {
    const r = spawnSync(process.execPath, [self, "child", name], { env: { ...process.env, RELAY_LOCK_TIMEOUT_MS: "800" }, encoding: "utf8", timeout: 30_000 });
    const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("RESULT "));
    return { status: r.status, res: line ? JSON.parse(line.slice(7)) : null, stderr: (r.stderr ?? "").slice(0, 200) };
  };

  const a = run("idle-in-transaction");
  check(a.status === 0 && a.res?.result === "rejected", "backend killed inside a transaction: the request fails, the process survives", { status: a.status, res: a.res, stderr: a.stderr });
  check(a.res?.after === 1 && a.res?.txAfter === 2, "after that, queries and transactions still work", a.res);

  const b = run("original-error-preserved");
  check(b.status === 0 && b.res?.error === "original failure", "a failed ROLLBACK doesn't replace the original error", { status: b.status, res: b.res, stderr: b.stderr });

  const c = run("idle-pooled-client");
  check(c.status === 0 && c.res?.result === "survived" && c.res?.after === 1, "idle pooled client killed: the process survives and the pool recovers", { status: c.status, res: c.res, stderr: c.stderr });

  const d = run("killed-mid-query");
  check(d.status === 0 && d.res?.result === "rejected" && d.res?.idleRightAfter === 0 && d.res?.immediateErrors?.length === 0,
    "backend killed mid-query: the dead client isn't returned to the pool (next queries all succeed immediately)", { status: d.status, res: d.res, stderr: d.stderr });
  if (process.env.PG_ERROR_TEST_OUTCOMES !== "0") {
    const lt = run("lock-timeout-not-committed");
    check(lt.status === 0 && lt.res?.code === "retryable_not_committed" && lt.res?.committed === false && lt.res?.rowExists === false && lt.res?.calls === 1,
      "lock timeout before COMMIT: retryable_not_committed, committed=false, nothing written, callback ran once", { status: lt.status, res: lt.res, stderr: lt.stderr });
    const lc = run("lost-during-commit");
    check(lc.status === 0 && lc.res?.code === "outcome_unknown" && lc.res?.committed === "unknown" && lc.res?.calls === 1 && lc.res?.idleRightAfter === 0,
      "connection lost while COMMIT is in flight: outcome_unknown (not 'failed'), not retried, dead client not pooled", { status: lc.status, res: lc.res, stderr: lc.stderr });
    const ae = run("app-error-unchanged");
    check(ae.status === 0 && ae.res?.message === "idempotency_conflict" && ae.res?.isDbError === false, "application errors pass through unchanged", ae.res);
  }
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[2] === "child") child(process.argv[3]).catch((e) => { console.error(e); process.exit(3); });
else parent();
