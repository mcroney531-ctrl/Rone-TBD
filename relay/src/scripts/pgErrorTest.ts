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
    const r = spawnSync(process.execPath, [self, "child", name], { env: process.env, encoding: "utf8", timeout: 30_000 });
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

  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[2] === "child") child(process.argv[3]).catch((e) => { console.error(e); process.exit(3); });
else parent();
