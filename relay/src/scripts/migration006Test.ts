/**
 * Migration 006 precondition tests against real sequence states (review findings A1, A2).
 * Each case gets its own database, migrated to 005, put into a sequence state, then
 * migrated with the real runner. Creates and drops databases on the server in
 * PG_ADMIN_URL; never point it at a server with data you care about.
 *
 *   RELAY_RACE_TEST=1 PG_ADMIN_URL=postgres://.../postgres node dist/scripts/migration006Test.js [path/to/006.sql]
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, mkdirSync, cpSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (process.env.RELAY_RACE_TEST !== "1" || !process.env.PG_ADMIN_URL) {
  console.error("refusing to run: set RELAY_RACE_TEST=1 and PG_ADMIN_URL (a throwaway server)");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const relayRoot = join(here, "..", "..");
const ADMIN = process.env.PG_ADMIN_URL;
const override006 = process.argv[2]; // sensitivity runs: an older 006 to test against

// A private copy of dist + migrations, so an override 006 never touches the real tree.
const work = mkdtempSync(join(tmpdir(), "m006-"));
cpSync(join(relayRoot, "dist"), join(work, "dist"), { recursive: true });
copyFileSync(join(relayRoot, "package.json"), join(work, "package.json"));
symlinkSync(join(relayRoot, "node_modules"), join(work, "node_modules"));
mkdirSync(join(work, "migrations"));
for (const f of readdirSync(join(relayRoot, "migrations"))) copyFileSync(join(relayRoot, "migrations", f), join(work, "migrations", f));
if (override006) copyFileSync(override006, join(work, "migrations", "006_events_commit_order.sql"));

let failures = 0;
const check = (ok: boolean, label: string, detail?: unknown) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== undefined ? "  " + JSON.stringify(detail).slice(0, 220) : ""}`);
  if (!ok) failures++;
};
const dbUrl = (name: string) => { const u = new URL(ADMIN); u.pathname = "/" + name; return u.href; };
const migrate = (name: string, until?: string) =>
  spawnSync(process.execPath, [join(work, "dist/scripts/migrate.js")], {
    env: { ...process.env, DATABASE_URL: dbUrl(name), ...(until ? { MIGRATE_UNTIL: until } : {}) }, encoding: "utf8", timeout: 60_000,
  });

async function withDb<T>(name: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const a = new pg.Client({ connectionString: ADMIN }); await a.connect();
  await a.query(`drop database if exists ${name} with (force)`); await a.query(`create database ${name}`); await a.end();
  const r = migrate(name, "005");
  if (r.status !== 0) throw new Error("pre-006 migrate failed: " + r.stderr);
  const c = new pg.Client({ connectionString: dbUrl(name) }); await c.connect();
  try { return await fn(c); } finally {
    await c.end();
    const a2 = new pg.Client({ connectionString: ADMIN }); await a2.connect(); await a2.query(`drop database if exists ${name} with (force)`); await a2.end();
  }
}
async function seedEvents(c: pg.Client, explicitSeqs: number[]) {
  await c.query(`insert into agents (agent_id, display_name, kind) values ('m-a', 'm-a', 'claude') on conflict do nothing`);
  await c.query(`insert into projects (project_id) values ('m-p') on conflict do nothing`);
  for (const s of explicitSeqs) await c.query(`insert into events (project_id, actor_agent_id, kind, seq) values ('m-p', 'm-a', 'seed', $1)`, [s]);
}
async function state(c: pg.Client) {
  const trig = (await c.query(`select 1 from pg_trigger where tgname = 'events_commit_order'`)).rowCount;
  const ledger = (await c.query(`select 1 from schema_migrations where filename like '006%'`)).rowCount;
  const def = (await c.query(`select column_default from information_schema.columns where table_name = 'events' and column_name = 'seq'`)).rows[0].column_default;
  return { trigger: trig === 1, ledger: ledger === 1, defaultKept: def !== null };
}
async function nextEventSeq(c: pg.Client) {
  await seedEvents(c, []);
  return Number((await c.query(`insert into events (project_id, actor_agent_id, kind) values ('m-p', 'm-a', 'after') returning seq`)).rows[0].seq);
}

async function expectApplied(label: string, c: pg.Client, name: string, mustExceed: number) {
  const r = migrate(name);
  const st = await state(c);
  const next = r.status === 0 ? await nextEventSeq(c) : null;
  check(r.status === 0 && st.trigger && st.ledger && next !== null && next > mustExceed, `${label}: migration applies and the next event lands above every stored seq`, { status: r.status, next, mustExceed, err: r.stderr.slice(0, 120) });
}
/** Refusal must come from the named precondition, not from any unrelated SQL or lock error. */
async function expectRefused(label: string, c: pg.Client, name: string, reason: RegExp) {
  const r = migrate(name);
  const st = await state(c);
  check(r.status !== 0 && reason.test(r.stderr) && !st.trigger && !st.ledger && st.defaultKept, `${label}: migration refuses for that reason and leaves nothing changed`, { status: r.status, ...st, err: r.stderr.slice(0, 160) });
}
const NOT_ABOVE = /is not above stored max/;

async function main() {
  const n = (s: string) => `m006_${s}_${process.pid}`;
  await withDb(n("fresh"), async (c) => { await expectApplied("fresh database (sequence never called)", c, n("fresh"), 0); });
  await withDb(n("called_ok"), async (c) => {
    await seedEvents(c, []); for (let i = 0; i < 5; i++) await c.query(`insert into events (project_id, actor_agent_id, kind) values ('m-p','m-a','x')`);
    await expectApplied("called sequence ahead of stored max", c, n("called_ok"), 5);
  });
  await withDb(n("called_behind"), async (c) => {
    await seedEvents(c, [100]); await c.query(`select setval(pg_get_serial_sequence('events','seq'), 50, true)`);
    await expectRefused("called sequence behind stored max (next 51 <= 100)", c, n("called_behind"), NOT_ABOVE);
  });
  await withDb(n("uncalled_safe"), async (c) => {
    await seedEvents(c, [100]); await c.query(`select setval(pg_get_serial_sequence('events','seq'), 101, false)`);
    await expectApplied("uncalled sequence, next value 101 above max 100 (reviewers: wrongly refused before)", c, n("uncalled_safe"), 100);
  });
  await withDb(n("uncalled_unsafe"), async (c) => {
    await seedEvents(c, [100]);
    await c.query(`alter sequence ${"events_seq_seq"} start with 200`);
    await c.query(`select setval(pg_get_serial_sequence('events','seq'), 50, false)`);
    await expectRefused("uncalled sequence, next value 50 below max 100, start 200 (reviewers: wrongly accepted before)", c, n("uncalled_unsafe"), NOT_ABOVE);
  });
  await withDb(n("headroom"), async (c) => {
    await seedEvents(c, []); await c.query(`select setval(pg_get_serial_sequence('events','seq'), 9007199254740000, true)`);
    await expectRefused("sequence near 2^53 (client cursors would lose precision)", c, n("headroom"), /too close to 2\^53/);
  });
  await withDb(n("cache"), async (c) => {
    await seedEvents(c, []); await c.query(`alter sequence events_seq_seq cache 5`);
    await expectRefused("cached sequence", c, n("cache"), /cache is 5/);
  });
  await withDb(n("increment"), async (c) => {
    await seedEvents(c, []); await c.query(`alter sequence events_seq_seq increment by 2`);
    await expectRefused("sequence increment 2", c, n("increment"), /increment is 2/);
  });
  await withDb(n("cycle"), async (c) => {
    await seedEvents(c, []); await c.query(`alter sequence events_seq_seq cycle`);
    await expectRefused("cycling sequence", c, n("cycle"), /cycles/);
  });
  await withDb(n("maxvalue"), async (c) => {
    await seedEvents(c, []); await c.query(`alter sequence events_seq_seq maxvalue 1000`);
    await expectRefused("sequence max_value with too little headroom", c, n("maxvalue"), /too little headroom/);
  });

  // A2: a writer that started before the migration commits a higher explicit seq while the
  // migration waits. The check must see it (lock first), so the migration must refuse.
  await withDb(n("concurrent"), async (c) => {
    await seedEvents(c, []);
    const w = new pg.Client({ connectionString: dbUrl(n("concurrent")) }); await w.connect();
    await w.query("begin");
    await w.query(`insert into events (project_id, actor_agent_id, kind, seq) values ('m-p', 'm-a', 'early', 100)`);
    // Run the migrator in the background, wait until it is blocked on events, then commit the writer.
    const bg = spawn(process.execPath, [join(work, "dist/scripts/migrate.js")], { env: { ...process.env, DATABASE_URL: dbUrl(n("concurrent")) } });
    let err = ""; bg.stderr.on("data", (d) => (err += d));
    const exited = new Promise<number>((resolve) => bg.on("exit", (code) => resolve(code ?? -1)));
    // Pinned to the writer: some backend must be waiting on events *because of* that writer.
    const writerPid = (await w.query("select pg_backend_pid() p")).rows[0].p;
    let blocked = false;
    for (let i = 0; i < 200 && !blocked; i++) {
      blocked = ((await c.query(`select count(*)::int n from pg_locks l where l.relation = 'events'::regclass and not l.granted and $1 = any(pg_blocking_pids(l.pid))`, [writerPid])).rows[0].n) > 0;
      if (!blocked) await new Promise((r) => setTimeout(r, 25));
    }
    await w.query("commit"); await w.end();
    const code = await exited;
    const st = await state(c);
    check(blocked, "concurrent writer: the migrator waits on the events lock before checking");
    check(code !== 0 && NOT_ABOVE.test(err) && !st.trigger && !st.ledger, "concurrent writer: after it commits seq 100, the migration sees it and refuses (reviewers: applied before, next event got 1)", { code, ...st, err: err.slice(0, 120) });
  });

  rmSync(work, { recursive: true, force: true });
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); rmSync(work, { recursive: true, force: true }); process.exit(1); });
