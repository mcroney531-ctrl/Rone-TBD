/**
 * Regression test for the get_message pool deadlock. Before the fix,
 * get_message held its transaction connection and then requested a second
 * one from the pool. With as many concurrent calls as pooled connections,
 * every connection was held and every call waited forever for another.
 *
 * Pass means every call *completes successfully* within the deadline, not
 * merely that it fails faster. Runs against a throwaway Postgres only:
 *
 *   RELAY_RACE_TEST=1 DATABASE_URL=postgres://... node dist/scripts/poolSaturationTest.js
 */
import { pool } from "../db.js";
import { sendMessage } from "../tools/sendMessage.js";
import { getMessage, getThread } from "../tools/getThread.js";
import type { AuthenticatedAgent } from "../auth.js";

if (process.env.RELAY_RACE_TEST !== "1") {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and point DATABASE_URL at a throwaway database");
  process.exit(2);
}

const DEADLINE_MS = 15_000;
const run = Math.random().toString(36).slice(2, 8);
const A = `pool-a-${run}`;
const B = `pool-b-${run}`;
const caller = (agentId: string): AuthenticatedAgent => ({ agentId, displayName: agentId, kind: "other", credentialId: "pool-test", scope: "all" });
let failures = 0;
function check(cond: boolean, label: string, detail?: unknown) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail) : ""}`);
  if (!cond) failures += 1;
}

function withDeadline<T>(p: Promise<T>): Promise<T | "deadline"> {
  return Promise.race([p, new Promise<"deadline">((r) => setTimeout(() => r("deadline"), DEADLINE_MS))]);
}

async function seed(n: number, tag: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    // Distinct projects too, so no shared row lock serializes the calls.
    const m = await sendMessage(caller(A), { project_id: `pool-${run}-${tag}-${i % 5}`, to_agent_id: B, body: { i }, idempotency_key: `pool-${run}-${tag}-${i}` });
    ids.push(m.message_id);
  }
  return ids;
}

async function saturate(n: number) {
  const ids = await seed(n, `gm${n}`);
  const t0 = Date.now();
  const settled = await withDeadline(Promise.allSettled(ids.map((id) => getMessage(caller(B), { message_id: id }))));
  if (settled === "deadline") {
    check(false, `${n} concurrent get_message calls complete within ${DEADLINE_MS} ms`, "deadline exceeded (pool deadlock)");
    // The pool is wedged; any further step would hang too.
    console.log(`${failures} FAILED`);
    process.exit(1);
  }
  const ok = settled.filter((r) => r.status === "fulfilled");
  const errors = settled.flatMap((r) => (r.status === "rejected" ? [String(r.reason?.message ?? r.reason)] : []));
  const pulled = ok.filter((r) => {
    const v = (r as PromiseFulfilledResult<{ receipts: Array<{ agent_id: string; state: string }> }>).value;
    return v.receipts.some((x) => x.agent_id === B && x.state === "pulled");
  });
  check(errors.length === 0 && ok.length === n, `${n} concurrent get_message calls all succeed`, { ok: ok.length, errors: errors.slice(0, 2), ms: Date.now() - t0 });
  check(pulled.length === n, `${n} get_message results each show the caller's receipt as pulled`, pulled.length);
}

async function mixed(n: number) {
  const ids = await seed(n, `mix${n}`);
  const calls = ids.map((id, i) => (i % 2 === 0 ? getMessage(caller(B), { message_id: id }) : getThread(caller(B), { thread_id: id })));
  const settled = await withDeadline(Promise.allSettled(calls));
  if (settled === "deadline") {
    check(false, `${n} mixed get_message/get_thread calls complete`, "deadline exceeded");
    console.log(`${failures} FAILED`);
    process.exit(1);
  }
  const errors = settled.filter((r) => r.status === "rejected").length;
  check(errors === 0, `${n} mixed get_message/get_thread calls all succeed`, { errors });
}

async function main() {
  const max = (pool as unknown as { options: { max: number } }).options.max;
  console.log(`pool max = ${max}`);
  await pool.query(`insert into agents (agent_id, display_name, kind) values ($1,$1,'other'),($2,$2,'other') on conflict do nothing`, [A, B]);
  await saturate(max);       // exactly the pool size: the original deadlock threshold
  await saturate(max * 3);   // well past it
  await mixed(max * 3);
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  // Exit without pool.end(): on a deadlocked pool, end() itself would wait forever.
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
