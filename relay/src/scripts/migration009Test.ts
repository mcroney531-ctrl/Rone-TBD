/**
 * Migration 009 on a populated database (review findings B2, B5): historical data written
 * before 009, then 009, then the new code against it. Creates and drops its own database
 * on the server in PG_ADMIN_URL. Throwaway servers only.
 *
 *   RELAY_RACE_TEST=1 PG_ADMIN_URL=postgres://.../postgres node dist/scripts/migration009Test.js
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (process.env.RELAY_RACE_TEST !== "1" || !process.env.PG_ADMIN_URL) {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and PG_ADMIN_URL (a throwaway server)");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const name = `m009_${process.pid}`;
const dbUrl = (() => { const u = new URL(process.env.PG_ADMIN_URL!); u.pathname = "/" + name; return u.href; })();
let failures = 0;
const check = (ok: boolean, label: string, detail?: unknown) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 220) : ""}`);
  if (!ok) failures++;
};
const migrate = (until?: string) => spawnSync(process.execPath, [join(here, "migrate.js")], { env: { ...process.env, DATABASE_URL: dbUrl, ...(until ? { MIGRATE_UNTIL: until } : {}) }, encoding: "utf8" });

async function main() {
  process.env.DATABASE_URL = dbUrl; // before anything imports ../db.js
  const admin = new pg.Client({ connectionString: process.env.PG_ADMIN_URL }); await admin.connect();
  await admin.query(`drop database if exists ${name} with (force)`); await admin.query(`create database ${name}`); await admin.end();
  const pre = migrate("007");
  if (pre.status !== 0) throw new Error(pre.stderr);

  // ---- history, written before 009 (raw SQL, as any pre-009 application would leave it) ----
  const c = new pg.Client({ connectionString: dbUrl }); await c.connect();
  await c.query(`insert into agents (agent_id, display_name, kind, scope) values ('h-a','h-a','claude','all'), ('h-r','h-r','gpt','restricted')`);
  for (const p of ["h-p", "h-q"]) { await c.query(`insert into projects (project_id) values ($1)`, [p]); await c.query(`insert into project_state (project_id) values ($1)`, [p]); }
  await c.query(`insert into agent_project_access (agent_id, project_id, access, granted_by) values ('h-r','h-p','participate','t'), ('h-r','h-q','participate','t')`);
  const { hashPayload } = await import("../idempotency.js");
  const oldMsg = async (agent: string, project: string, key: string, to: string, body: object) => {
    const payload = { project_id: project, to_agent_id: to, body, idempotency_key: key };
    const id = `old-${agent}-${project}-${key}`;
    await c.query(`insert into messages (message_id, idempotency_key, request_hash, project_id, thread_id, from_agent_id, to_agent_id, broadcast, body) values ($1,$2,$3,$4,$1,$5,$6,false,$7)`,
      [id, key, hashPayload(payload), project, agent, to, JSON.stringify(body)]);
    await c.query(`insert into message_receipts (message_id, agent_id) values ($1, $2)`, [id, to]);
    return id;
  };
  const histP = await oldMsg("h-a", "h-p", "K1", "h-r", { t: "historical in P" });
  await oldMsg("h-a", "h-q", "K2", "h-a", { t: "historical in Q" });
  await oldMsg("h-r", "h-q", "K4", "h-a", { t: "restricted, in Q" });
  for (let i = 0; i < 12; i++) await c.query(`insert into events (project_id, actor_agent_id, kind) values ($1, 'h-a', 'hist')`, [i % 3 === 0 ? "h-q" : "h-p"]);
  const seqBefore = (await c.query(`select event_id, seq from events order by seq`)).rows;
  await c.end();

  // ---- 009 ----
  const up = migrate();
  check(up.status === 0 && /009_project_local_cursor_and_keys/.test(up.stdout), "009 applies on a populated database", { status: up.status, err: up.stderr.slice(0, 160) });
  const d = new pg.Client({ connectionString: dbUrl }); await d.connect();
  const seqAfter = (await d.query(`select event_id, seq from events order by seq`)).rows;
  check(JSON.stringify(seqBefore) === JSON.stringify(seqAfter), "global seq values unchanged by the backfill");
  const back = (await d.query(`select project_id, array_agg(project_seq order by seq) s from events group by 1 order by 1`)).rows;
  check(back.every((r) => r.s.every((v: string, i: number) => Number(v) === i + 1)), "project_seq backfilled 1..n per project, in seq order", back.map((r) => [r.project_id, r.s.length]));
  const nn = (await d.query(`select count(*)::int n from events where project_seq is null`)).rows[0].n;
  check(nn === 0, "no event without project_seq");
  await d.end();

  // ---- the new code against the migrated history ----
  const { sendMessage } = await import("../tools/sendMessage.js");
  const { listEvents } = await import("../tools/events.js");
  const { recordEvent } = await import("../projects.js");
  const { pool, withTransaction } = await import("../db.js");
  const who = (id: string, scope: "all" | "restricted") => ({ agentId: id, displayName: id, kind: "other", credentialId: "m9", scope }) as any;
  const a = who("h-a", "all"), r = who("h-r", "restricted");
  const replay = await sendMessage(a, { project_id: "h-p", to_agent_id: "h-r", body: { t: "historical in P" }, idempotency_key: "K1" });
  check(replay.replayed === true && replay.message_id === histP, "a pre-009 key retried in its own project replays the historical message", replay);
  const conflict = await sendMessage(a, { project_id: "h-p", to_agent_id: "h-r", body: { t: "different" }, idempotency_key: "K1" }).catch((e) => ({ error: (e as Error).message }));
  check((conflict as any).error === "idempotency_conflict", "a pre-009 key with a different payload in its own project still conflicts", conflict);
  const elsewhere = await sendMessage(a, { project_id: "h-p", to_agent_id: "h-r", body: { t: "new in P" }, idempotency_key: "K2" });
  check(elsewhere.replayed === false, "a key used in another project before 009 is free in this one", elsewhere);
  await pool.query(`delete from agent_project_access where agent_id = 'h-r' and project_id = 'h-q'`);
  const afterRevoke = await sendMessage(r, { project_id: "h-p", to_agent_id: "h-a", body: { t: "reuse" }, idempotency_key: "K4" }).catch((e) => ({ error: (e as Error).message }));
  check((afterRevoke as any).replayed === false, "access removed: reusing a historical key from the revoked project reveals nothing", afterRevoke);
  const rs = await Promise.allSettled(Array.from({ length: 10 }, () => sendMessage(a, { project_id: "h-p", to_agent_id: "h-r", body: { t: "c" }, idempotency_key: "K9" })));
  const rows = (await pool.query(`select count(*)::int n from messages where from_agent_id = 'h-a' and idempotency_key = 'K9'`)).rows[0].n;
  const vals = rs.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []));
  const ids = new Set(vals.map((v) => v.message_id));
  const stored = (await pool.query(`select message_id from messages where from_agent_id = 'h-a' and idempotency_key = 'K9'`)).rows[0]?.message_id;
  const fresh = vals.filter((v) => v.replayed === false).length, replays = vals.filter((v) => v.replayed === true).length;
  check(rows === 1 && vals.length === 10 && ids.size === 1 && [...ids][0] === stored && fresh === 1 && replays === 9,
    "10 concurrent sends with one key after 009: one row, every call returns that stored message, one fresh and nine replays", { rows, fulfilled: vals.length, ids: ids.size, matchesStored: [...ids][0] === stored, fresh, replays });
  await withTransaction((cl) => recordEvent(cl, "h-p", "h-a", "post", {}));
  const cur = (await listEvents(r, { project_id: "h-p", limit: 500 })).events.map((e: any) => e.seq);
  const total = Number((await pool.query(`select count(*) n from events where project_id = 'h-p'`)).rows[0].n);
  check(cur.length === total && total > 0 && cur.every((v: number, i: number) => v === i + 1) && cur[cur.length - 1] === total,
    "restricted cursor continues contiguously across the migration, through the newest event", { got: cur.length, total });
  await pool.end();

  const cleanup = new pg.Client({ connectionString: process.env.PG_ADMIN_URL }); await cleanup.connect();
  await cleanup.query(`drop database if exists ${name} with (force)`); await cleanup.end();
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); console.log("FAIL crashed"); process.exit(1); });
