# Relay operations notes

## Event writers and the commit-order lock

Migration 006 makes `events.seq` a correct cursor for `list_events(since_seq)`. A `BEFORE INSERT` trigger takes one transaction-scoped advisory lock and only then assigns `seq`. Every insert into `events` takes this lock, from any client, and holds it until that transaction commits or rolls back.

Rules for anyone writing to `events`, including manual SQL:

- **Commit promptly.** An open transaction that has inserted an event blocks every other event writer in every project. Application sessions give up after `lock_timeout` (10 s) and error. A manual session (psql, scripts) has no such limit unless you set one.
- **Insert events last.** After a transaction's first event insert, take no new row locks (`UPDATE`, `SELECT … FOR UPDATE`, `DELETE`, or inserts into tables with foreign keys to rows another session may lock). Otherwise the transaction can deadlock with another event writer. Postgres detects the deadlock and aborts one transaction, but it's still an error.
- **Never set `seq` by hand, update it, or disable the trigger.** The column has no default, so with the trigger disabled an insert that omits `seq` fails with a not-null violation. **But an insert that supplies an explicit `seq` succeeds with the trigger disabled, and bypasses the ordering guarantee completely.** Nothing in the schema stops that. Treat any explicit `seq`, and `ALTER TABLE events DISABLE TRIGGER`, as breaking the cursor contract for every consumer.
- **Don't change the sequence's `CACHE`** (it must stay 1), increment, or cycling, and don't move it backwards. Migration 006 refuses to apply if any of these are wrong. Nothing re-checks them afterwards.
- **Don't run sequence maintenance (`setval`, `ALTER SEQUENCE`) while 006 is being applied.** 006 locks `events` before checking, which excludes every event writer, but a table lock doesn't block operations on the sequence itself.

Application backstops (`src/db.ts`): pool acquisition timeout 10 s, `lock_timeout` 10 s, `idle_in_transaction_session_timeout` 60 s (overridable with `RELAY_POOL_ACQUIRE_TIMEOUT_MS`, `RELAY_LOCK_TIMEOUT_MS`, `RELAY_IDLE_IN_TX_TIMEOUT_MS`; final values are set in the production-copy rehearsal). They turn hangs into errors. They aren't the correctness mechanism.

**What callers see when a transaction fails on contention or the connection** (tool error bodies):

| `error` | `committed` | Meaning | What a caller should do |
|---|---|---|---|
| `retryable_not_committed` | `false` | Lock timeout, deadlock, serialization failure, pool timeout, or connection lost *before* COMMIT. Nothing was written. | Retry. |
| `outcome_unknown` | `"unknown"` | The connection failed while COMMIT was in flight. The write may or may not exist. | Retry **with the same idempotency key**, which replays the original if it committed. Never treat this as a failure. |

The relay never retries a transaction itself. Other errors (`idempotency_conflict`, `not_found`, …) pass through unchanged.

## Migrations

`npm run migrate` applies each pending file and its `schema_migrations` row in one transaction, under an advisory lock that serializes concurrent migrators. An interrupted run leaves either both or neither, so re-running is always safe. Migration files must be transaction-safe: no `BEGIN`/`COMMIT` of their own, no `CREATE INDEX CONCURRENTLY`, no `VACUUM`.

The migrator has its own lock budgets, separate from request budgets:
- waiting for another migrator: `MIGRATE_LOCK_WAIT_MS`, default 5 minutes
- waiting for a table lock inside a migration: `MIGRATE_DDL_LOCK_TIMEOUT_MS`, default 30 s
- no idle-in-transaction limit

`lock_timeout` bounds lock *acquisition* only; once a lock is held, the statement runs to completion.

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
8. **Quiet window.** 006 takes `ACCESS EXCLUSIVE` on `events` *first* and holds it until it commits. Every reader and writer of `events` waits during that time, which is milliseconds on a small table. Acquiring the lock is bounded by `MIGRATE_DDL_LOCK_TIMEOUT_MS`. If it times out, re-run it; nothing is left half-applied. Measure the hold time in the rehearsal.
9. **After deploy:** `whoami` and a send/read round trip from one identity, plus a check of the Railway logs for lock-timeout errors.

## Pre-deploy checklist: R6 (`claude/relay-r6`)

R6 adds the project boundary for restricted agents (migration 007, `src/authz.ts`). Everything above still applies; R6 assumes 006 is already in place.

1. **Owner approval** for the deploy itself, and **dual independent review** of R6 first: it is the primary authorization boundary. Deploying R6 changes nothing for existing identities: every current agent stays `scope = 'all'`, the column's default.
2. **Rolling back past R6 removes the boundary.** Schema compatibility is not security: pre-R6 code runs fine on a 007 database, but it ignores `agents.scope` and `agent_project_access`, so every restricted agent becomes unrestricted the moment it serves traffic. Once any restricted credential exists (bearer token or OAuth grant), **disable those credentials before rolling back to code that doesn't enforce R6**: revoke the bearer credentials (`update agent_credentials set revoked_at = now() where agent_id in (select agent_id from agents where scope = 'restricted')`) and turn off OAuth (`OAUTH_ENABLED=false`, then revoke its grants). Re-enable them only after R6 enforcement is back.
3. **007 is additive only:** one column with a default, one new table and an index. It doesn't rewrite `events` or take long locks on hot tables. Previously deployed code ignores both, so a rollback of the application leaves a working pair. Working, not secure: see item 2. Verified on 2026-11-29: the pre-R6 server at `08f13d7` served the full R6 test run against a database migrated through 007.
4. **Tests, on Postgres 18 (staging) before production:** `r6Test.ts` (63 checks), the three contract tests, `raceTest.ts` and `poolSaturationTest.ts`. Done on 2026-11-29; see "Staging validation" below.
5. **Access changes** go through `npm run set-project-access` with database access. There is no HTTP endpoint for it. Grants never create projects, and a change applies to the agent's next request, because access is checked on every call and never cached in a token or session.
6. **Errors restricted agents see:** `not_found` for anything outside their projects, whether it exists or not; `tool_not_permitted` for tools their level doesn't allow; `recipient_not_permitted` when a message names a restricted recipient without participate access on that project, for any sender.
7. **Historical delivery grants nothing.** A receipt created while an agent had access stays in the database after access is removed, but `get_inbox`, `get_message`, `get_thread` and `ack_message` stop showing or changing it. That's tested.

## Staging validation (Postgres 18)

Staging is the separate Railway project `agent-relay-staging`: its own Postgres 18.7, relay and domain, with no shared variables or data. `ops/staging-suite.sh` runs inside it as the `suite-runner` service, pinned to one commit. Each run creates a throwaway database on the staging server, migrates it from empty, starts the relay locally, generates in-memory test tokens (never logged), runs every suite present at that commit, then drops the database and exits. It refuses to run outside the staging project or against any host other than `postgres.railway.internal`.

| Date | Commit | Server | Migrations | acceptance | testNewTools | concurrency | raceTest | poolSaturation | r6Test |
|---|---|---|---|---|---|---|---|---|---|
| 2026-11-29 | `08f13d7` (R4/R5) | PG 18.7 | 001–006 from empty | 10/10 | 17/17 | 5/5 | 23/23 | 5/5 | not at this commit |
| 2026-11-29 | `18b659e` (R6) | PG 18.7 | 001–007 from empty | 10/10 | 17/17 | 5/5 | 23/23 | 5/5 | 63/63 |

Upgrade rehearsal: the staging relay was moved from `196b2b3` (the code production runs) to `18b659e` on a database already at 005. It applied 006 and 007 in about 50 ms and passed its health check. That shows the upgrade path works on Postgres 18. It doesn't show how the migrations behave on production's data volume and history: staging had almost no rows. **The rehearsal against a restored copy of production (R4/R5 checklist item 4) is still an open deployment gate.**

Staging identities (staging only, never used in production): `stg-claude-a` and `stg-claude-b` (unrestricted, one bearer credential each), and `stg-gpt` (restricted, kind `gpt`, no credential yet, `participate` on project `fs-staging`). Tokens were generated outside Railway, and only their SHA-256 hashes were sent to staging. Before inserting anything, the seed step checked the target: the staging project, server version 18, database `railway`, 7 migrations, no existing agents.

### Staging credentials: rotation, not storage

Staging bearer tokens are disposable. Nothing depends on keeping a copy. If the plaintext is lost or suspected exposed, mint new tokens and reseed; the previous `staging-seed` credentials for those agents are revoked in the same transaction.

1. Locally: `node ops/mint-staging-tokens.mjs <outfile> stg-claude-a stg-claude-b`. This writes the plaintext to `<outfile>` (mode 600; keep it in a password manager if you want it to outlive the machine) and prints a `SEED_HASHES` value.
2. On the staging `suite-runner` service, set `SEED_HASHES` to that value and `SUITE_B64` to `base64 -w0 ops/staging-seed.sh`. The service redeploys and runs the seed step once, then exits.
3. Check the `SEED` lines in its log. It refuses to run outside `agent-relay-staging`, against any host other than `postgres.railway.internal`, on anything but Postgres 18, or on a database that isn't migrated through 007. It logs the target before writing.
4. Set `SEED_HASHES` back to empty, and `SUITE_B64` back to `ops/staging-suite.sh`.

Only hashes ever reach Railway. Production credentials are never created this way.
