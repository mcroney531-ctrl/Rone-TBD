# Relay operations notes

## Event writers and the commit-order lock

Migration 006 makes `events.seq` a correct cursor for `list_events(since_seq)`. A `BEFORE INSERT` trigger takes one transaction-scoped advisory lock and only then assigns `seq`. Every insert into `events` takes this lock, from any client, and holds it until that transaction commits or rolls back.

Rules for anyone writing to `events`, including manual SQL:

- **Commit promptly.** An open transaction that has inserted an event blocks every other event writer in every project. Application sessions give up after `lock_timeout` (10 s) and error. A manual session (psql, scripts) has no such limit unless you set one.
- **Insert events last.** After a transaction's first event insert, take no new row locks (`UPDATE`, `SELECT … FOR UPDATE`, `DELETE`, or inserts into tables with foreign keys to rows another session may lock). Otherwise the transaction can deadlock with another event writer. Postgres detects the deadlock and aborts one transaction, but it's still an error.
- **Never set `seq` by hand, update it, or disable the trigger.** The column has no default, so with the trigger disabled an insert that omits `seq` fails with a not-null violation. **But an insert that supplies an explicit `seq` succeeds with the trigger disabled, and bypasses the ordering guarantee completely.** Nothing in the schema stops that. Treat any explicit `seq`, and `ALTER TABLE events DISABLE TRIGGER`, as breaking the cursor contract for every consumer.
- **Don't change the sequence's `CACHE`** (it must stay 1), increment, or cycling, and don't move it backwards. Migration 006 refuses to apply if any of these are wrong. Nothing re-checks them afterwards.
- **Don't run sequence maintenance (`setval`, `ALTER SEQUENCE`) while 006 is being applied.** 006 locks `events` before checking, which excludes every event writer, but a table lock doesn't block operations on the sequence itself.

Application backstops (`src/db.ts`): pool acquisition timeout 10 s, `lock_timeout` 10 s, `idle_in_transaction_session_timeout` 60 s (overridable with `RELAY_POOL_ACQUIRE_TIMEOUT_MS`, `RELAY_LOCK_TIMEOUT_MS`, `RELAY_IDLE_IN_TX_TIMEOUT_MS`; final values are set in the production-copy rehearsal). They turn hangs into errors. They aren't the correctness mechanism. A writer waiting on another writer's uncommitted duplicate idempotency key uses the same request `lock_timeout`; that is intended, since it is an ordinary request lock.

**What callers see when a transaction fails on contention or the connection** (tool error bodies):

| `error` | `committed` | Meaning | What a caller should do |
|---|---|---|---|
| `retryable_not_committed` | `false` | Nothing was written. Lock timeout (`55P03`), deadlock, serialization failure, pool timeout, or the session or connection lost *before* COMMIT: server shutdown or termination (`57P0x`), idle-in-transaction or idle-session timeout (`25P03`, `57P05`), protocol or connection failure (`08xxx`), socket error (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`, …). Also a connection already known dead when the work finished (COMMIT is never sent), and a COMMIT that Postgres answered with ROLLBACK (`commit_rolled_back`). `reason` names the cause. | Retry. |
| `outcome_unknown` | `"unknown"` | The connection failed while COMMIT was in flight. The write may or may not exist. | `send_message` and `publish_handoff`: retry **with the same idempotency key**, which replays the original if it committed. Tools without a key (`ack_message`, `resolve_thread`, `update_project_state`): re-read the current state first. Repeating an ack or a resolution leaves the same final state but adds another event; `update_project_state` fails its version check if the first attempt committed. Never treat this as a failure. |

The relay never retries a transaction itself. Other errors (`idempotency_conflict`, `not_found`, …) pass through unchanged.

## Migrations

`npm run migrate` applies each pending file and its `schema_migrations` row in one transaction, under an advisory lock that serializes concurrent migrators. An interrupted run leaves either both or neither, so re-running is always safe. Migration files must be transaction-safe: no `BEGIN`/`COMMIT` of their own, no `CREATE INDEX CONCURRENTLY`, no `VACUUM`.

The migrator has its own lock budgets, separate from request budgets:
- waiting for another migrator: `MIGRATE_LOCK_WAIT_MS`, default 5 minutes
- waiting for a table lock inside a migration: `MIGRATE_DDL_LOCK_TIMEOUT_MS`, default 30 s
- no idle-in-transaction limit

`lock_timeout` bounds lock *acquisition* only; once a lock is held, the statement runs to completion.

If the connection is lost while a migration's COMMIT is in flight, the migrator exits with "outcome unknown" rather than claiming a rollback. The migration and its ledger row commit together, so check `schema_migrations` for that file from a new connection: if the row is there it committed, and a rerun skips it.

**A recorded migration isn't a tested migration.** If a migration file changes after a database has applied it, that database keeps the old version, and re-running the migrator skips the file. Staging applied the reviewed 006 (`08f13d7`) before its preconditions were corrected. The corrected 006 is validated separately, on fresh databases and on a production-shaped upgrade (see the R4/R5 checklist).

## Pre-deploy checklist: R4/R5 (`claude/relay-r4-r5`)

The `get_message` pool-deadlock fix ships separately on `claude/relay-hotfix-get-message-pool` and doesn't need any of this.

1. **Owner approval** for the deploy itself.
2. **Production Postgres version.** Production runs Postgres 18. Run this branch's suites on staging's Postgres 18 (`ops/staging-suite.sh`) for the exact commit being deployed.
3. **Sequence state.** In production, check:
   ```sql
   select increment_by, cache_size, cycle, max_value from pg_sequences where sequencename = 'events_seq_seq';
   select last_value, is_called from events_seq_seq;   -- not pg_sequences.last_value, which is null until first use
   select max(seq) from events;
   ```
   The next value is `last_value + 1` if `is_called`, otherwise `last_value`, and it must be above `max(seq)`. Migration 006 checks the same conditions, plus headroom below 2^53, and refuses if any fail. Look first so a refusal isn't a surprise. `migration006Test.ts` covers each state.
4. **Rehearsal.** Restore a copy of production into a throwaway database. Run `npm run migrate`, then `raceTest.ts`, `poolSaturationTest.ts` and the three contract tests against it.
5. **Order.** Railway's start command is `npm run migrate && npm start`, so 006 runs automatically when the new deployment starts, before it serves traffic. The new code needs no schema change to run, but the commit-order guarantee only exists once 006 is applied.
6. **Rollback does not roll back the database.** If the new deployment fails after 006 has committed (for example, the app fails its health check), Railway keeps or restores the *previous application*, but the database stays migrated. So the deployed application must work against a post-006 database. Before deploying, re-verify this for whatever revision is actually deployed at the time: run its contract tests and `poolSaturationTest.ts` against a throwaway database migrated through 006. Verified again on 2026-11-29 with the **corrected** 006, as a production-shaped upgrade:
   1. `196b2b3`'s own runner built 001–005, and its app wrote 141 events (sequence called, `is_called = true`).
   2. This branch's runner applied 006.
   3. The database was cloned. On one copy, `196b2b3` (the rollback case) passed acceptance, testNewTools, concurrency and pool saturation. On the other, this branch passed those plus `raceTest` (42) and `pgErrorTest` (8).
   4. Every event written after the upgrade landed above the pre-upgrade maximum, with no null or duplicate `seq`.

   Old code inserts events without `seq`, and the trigger assigns it. The contract tests use fixed idempotency keys, so they only run once per database; that's why the rehearsal clones.
7. **Application rollback and schema reversal are different operations.**
   - *Application rollback* (Railway's previous deployment) leaves 006 in place. Old code works with it (item 6), and the ordering guarantee keeps holding.
   - *Schema reversal* removes the guarantee, and needs the owner's approval. Do it in one transaction, with writers excluded:
     ```sql
     begin;
     lock table events in access exclusive mode;
     drop trigger events_commit_order on events;
     drop function events_commit_order();
     alter table events alter column seq set default nextval(pg_get_serial_sequence('events','seq'));
     delete from schema_migrations where filename = '006_events_commit_order.sql';
     commit;
     ```
     A partial reversal, such as the trigger dropped but no default, leaves the table unwritable or unordered.
   - **Cursors across cutover.** 006 guarantees completeness only for events written after it is applied. Events written before it, under plain `nextval()`, may already have been skipped by a tailer that advanced past an uncommitted lower `seq`. 006 can't recover those. If a consumer needs completeness across cutover, re-read its projects from `since_seq = 0` once after deploy, or compare its cursor against `select seq from events where seq <= <cursor>` for gaps.
8. **Rollback limitation after R6's 009.** 009 makes message idempotency keys unique per (agent, project). This branch's replay lookup is agent-wide. So if the application is rolled back to this branch on a 009 database, and an agent has reused one key in two projects, that agent's send with the key gets `idempotency_conflict` instead of a replay. Nothing is corrupted. Keys are per request, so reuse across projects is not expected in practice.
9. **Historical cursor data.** 006 guarantees order from cutover on. It does not repair existing data. In the production-copy rehearsal, before cutover, check `select seq, count(*) from events group by seq having count(*) > 1` (must return no rows) and `select count(*) from events where seq is null` (must return 0). If not, decide on a repair before deploying.
10. **Quiet window.** 006 takes `ACCESS EXCLUSIVE` on `events` *first* and holds it until it commits. Every reader and writer of `events` waits during that time, which is milliseconds on a small table. Acquiring the lock is bounded by `MIGRATE_DDL_LOCK_TIMEOUT_MS`. If it times out, re-run it; nothing is left half-applied. Measure the hold time in the rehearsal.
11. **After deploy:** `whoami` and a send/read round trip from one identity, plus a check of the Railway logs for lock-timeout errors.
