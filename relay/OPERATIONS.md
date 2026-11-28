# Relay operations notes

## Event writers and the commit-order lock

Migration 006 makes `events.seq` a correct cursor for `list_events(since_seq)`. A `BEFORE INSERT` trigger takes one transaction-scoped advisory lock and only then assigns `seq`. Every insert into `events` takes this lock, from any client, and holds it until that transaction commits or rolls back.

Rules for anyone writing to `events`, including manual SQL:

- **Commit promptly.** An open transaction that has inserted an event blocks every other event writer in every project. Application sessions give up after `lock_timeout` (10 s) and error. A manual session (psql, scripts) has no such limit unless you set one.
- **Insert events last.** After a transaction's first event insert, take no new row locks (`UPDATE`, `SELECT … FOR UPDATE`, `DELETE`, or inserts into tables with foreign keys to rows another session may lock). Otherwise the transaction can deadlock with another event writer. Postgres detects the deadlock and aborts one transaction, but it's still an error.
- **Never set `seq` by hand, update it, or disable the trigger.** The column has no default. With the trigger disabled, inserts fail with a not-null violation, which is deliberate.
- **Don't change the sequence's `CACHE`** (it must stay 1), increment, or cycling, and don't move it backwards. Migration 006 refuses to apply if any of these are wrong. Nothing re-checks them afterwards.

Application backstops (`src/db.ts`): pool acquisition timeout 10 s, `lock_timeout` 10 s, `idle_in_transaction_session_timeout` 60 s. They turn hangs into errors. They aren't the correctness mechanism.

## Migrations

`npm run migrate` applies each pending file and its `schema_migrations` row in one transaction, under an advisory lock that serializes concurrent migrators. An interrupted run leaves either both or neither, so re-running is always safe. Migration files must be transaction-safe: no `BEGIN`/`COMMIT` of their own, no `CREATE INDEX CONCURRENTLY`, no `VACUUM`.

## Pre-deploy checklist: R4/R5 (`claude/relay-r4-r5`)

The `get_message` pool-deadlock fix ships separately on `claude/relay-hotfix-get-message-pool` and doesn't need any of this.

1. **Owner approval** for the deploy itself.
2. **Production Postgres version** is known and compatible. All testing so far ran on Postgres 16.
3. **Sequence state.** In production, check `select increment_by, cache_size, cycle, last_value from pg_sequences where sequencename = 'events_seq_seq'` and `select max(seq) from events`. Migration 006 checks the same conditions and refuses if they fail. Look first so a refusal isn't a surprise.
4. **Rehearsal.** Restore a copy of production into a throwaway database. Run `npm run migrate`, then `raceTest.ts`, `poolSaturationTest.ts` and the three contract tests against it.
5. **Order.** Railway's start command is `npm run migrate && npm start`, so 006 runs automatically when the new deployment starts, before it serves traffic. The new code needs no schema change to run, but the commit-order guarantee only exists once 006 is applied.
6. **Rollback does not roll back the database.** If the new deployment fails after 006 has committed (for example, the app fails its health check), Railway keeps or restores the *previous application*, but the database stays migrated. So the deployed application must work against a post-006 database. Before deploying, re-verify this for whatever revision is actually deployed at the time: run its contract tests and `poolSaturationTest.ts` against a throwaway database migrated through 006. Verified on 2026-11-28 for `196b2b3`: on a database with 001 to 005 applied by its own runner and 006 by the new runner, its acceptance (10), testNewTools (17), concurrency (5) and pool-saturation tests all pass. 154 events were written, with no null or duplicate `seq`. Old code inserts events without `seq`, and the trigger assigns it.
7. **006 has no down-migration.** If it ever had to be reversed, restore the column default (`alter table events alter column seq set default nextval(pg_get_serial_sequence('events','seq'))`), drop the trigger and function, and delete the `schema_migrations` row. Do that only with the owner's approval.
8. **Quiet window.** 006 takes a brief `ACCESS EXCLUSIVE` lock on `events` to drop the column default, bounded by `lock_timeout`. If it times out, re-run it. Nothing is left half-applied.
9. **After deploy:** `whoami` and a send/read round trip from one identity, plus a check of the Railway logs for lock-timeout errors.
