// Bridge-local durable store (SQLite on the service volume). Never touches the relay database.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function openStore(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "bridge.db"));
  db.exec(`
    pragma journal_mode = wal;
    pragma synchronous = full;
    create table if not exists meta (key text primary key, value text);
    create table if not exists events (event_id text primary key, seq integer not null, kind text not null, done_at text not null);
    create table if not exists outputs (
      output_id integer primary key,
      key text not null unique,            -- relay_message_id:role:chunk, also the Slack metadata key
      relay_message_id text not null,
      relay_thread_id text not null,
      role text not null check (role in ('message','root')),
      chunk integer not null, n_chunks integer not null,
      text text not null,
      state text not null check (state in ('planned','sending','confirmed','held')),
      slack_ts text, thread_ts text, note text, updated_at text not null
    );
    create table if not exists threads (relay_thread_id text primary key, slack_root_ts text not null);
  `);
  const now = () => new Date().toISOString();
  const get = (k) => db.prepare(`select value from meta where key = ?`).get(k)?.value ?? null;
  const set = (k, v) => v === null ? db.prepare(`delete from meta where key = ?`).run(k) : db.prepare(`insert into meta(key,value) values(?,?) on conflict(key) do update set value = excluded.value`).run(k, String(v));
  const tx = (fn) => { db.exec("begin immediate"); try { const r = fn(); db.exec("commit"); return r; } catch (e) { db.exec("rollback"); throw e; } };
  return {
    db, now, get, set, tx,
    cursor: () => Number(get("cursor") ?? 0),
    outputsFor: (mid) => db.prepare(`select * from outputs where relay_message_id = ? order by role desc, chunk`).all(mid),
    outputsInState: (s) => db.prepare(`select * from outputs where state = ? order by output_id`).all(s),
    output: (id) => db.prepare(`select * from outputs where output_id = ?`).get(id),
    planOutput: (o) => db.prepare(`insert into outputs(key, relay_message_id, relay_thread_id, role, chunk, n_chunks, text, state, updated_at)
        values(?,?,?,?,?,?,?,'planned',?) on conflict(key) do nothing`).run(o.key, o.relay_message_id, o.relay_thread_id, o.role, o.chunk, o.n_chunks, o.text, now()),
    setState: (id, state, extra = {}) => db.prepare(`update outputs set state = ?, slack_ts = coalesce(?, slack_ts), thread_ts = coalesce(?, thread_ts), note = ?, updated_at = ? where output_id = ?`)
      .run(state, extra.slack_ts ?? null, extra.thread_ts ?? null, extra.note ?? null, now(), id),
    thread: (tid) => db.prepare(`select slack_root_ts from threads where relay_thread_id = ?`).get(tid)?.slack_root_ts ?? null,
    mapThread: (tid, ts) => db.prepare(`insert into threads(relay_thread_id, slack_root_ts) values(?,?) on conflict(relay_thread_id) do nothing`).run(tid, ts),
    eventDone: (e) => db.prepare(`insert into events(event_id, seq, kind, done_at) values(?,?,?,?) on conflict(event_id) do nothing`).run(e.event_id, e.seq, e.kind, now()),
    counts: () => db.prepare(`select state, count(*) n from outputs group by state`).all(),
  };
}

/** Exclusive single-worker lock: an open EXCLUSIVE transaction on a separate file for the process lifetime. */
export function acquireLock(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "worker.lock.db"));
  db.exec("pragma locking_mode = exclusive");
  db.exec("create table if not exists holder (id integer primary key, pid integer, host text, since text)");
  db.exec("begin exclusive"); // throws "database is locked" if another worker holds it
  db.prepare("insert or replace into holder(id,pid,host,since) values(1,?,?,?)").run(process.pid, process.env.HOSTNAME ?? "", new Date().toISOString());
  return db; // keep the reference (and the transaction) open until exit
}
