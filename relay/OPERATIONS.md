# Relay operations notes

## Event writers and the commit-order lock

Migration 006 makes `events.seq` a correct cursor for `list_events(since_seq)`. A `BEFORE INSERT` trigger takes one transaction-scoped advisory lock and only then assigns `seq`. Every insert into `events` takes this lock, from any client, and holds it until that transaction commits or rolls back.

Rules for anyone writing to `events`, including manual SQL:

- **Commit promptly.** An open transaction that has inserted an event blocks every other event writer in every project. Application sessions give up after `lock_timeout` (10 s) and error. A manual session (psql, scripts) has no such limit unless you set one.
- **Insert events last.** After a transaction's first event insert, take no new row locks (`UPDATE`, `SELECT … FOR UPDATE`, `DELETE`, or inserts into tables with foreign keys to rows another session may lock). Otherwise the transaction can deadlock with another event writer. Postgres detects the deadlock and aborts one transaction, but it's still an error.
- **Never set `seq` by hand, update it, or disable the trigger.** The column has no default, so with the trigger disabled an insert that omits `seq` fails with a not-null violation. **But an insert that supplies an explicit `seq` succeeds with the trigger disabled, and bypasses the ordering guarantee completely.** Nothing in the schema stops that. Treat any explicit `seq`, and `ALTER TABLE events DISABLE TRIGGER`, as breaking the cursor contract for every consumer.
- **Don't change the sequence's `CACHE`** (it must stay 1), increment, or cycling, and don't move it backwards. Migration 006 refuses to apply if any of these are wrong. Nothing re-checks them afterwards.
- **Write events under `READ COMMITTED`.** After 009 the trigger computes each project's next `project_seq` from the rows visible once it holds the lock. A writer with an older snapshot (`REPEATABLE READ` or `SERIALIZABLE` started before the lock) can miss the latest row and fail on the unique index. The relay always uses `READ COMMITTED`; scripts and maintenance jobs must too.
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
     **Not applicable once R6's 009 is applied.** The same trigger then also fills the required `project_seq`, so this reversal leaves every event insert failing (`23502`, null `project_seq`). There is no tested reversal for a 009 database; application rollback is the supported path.
   - **Cursors across cutover.** 006 guarantees completeness only for events written after it is applied. Events written before it, under plain `nextval()`, may already have been skipped by a tailer that advanced past an uncommitted lower `seq`. 006 can't recover those. If a consumer needs completeness across cutover, re-read its projects from `since_seq = 0` once after deploy, or compare its cursor against `select seq from events where seq <= <cursor>` for gaps.
8. **Rollback limitation after R6's 009.** 009 makes message idempotency keys unique per (agent, project). This branch's replay lookup is agent-wide and takes the first matching row. So if the application is rolled back to this branch on a 009 database, and an agent has used one key in two projects, a retry with that key either replays its own project's message or gets `idempotency_conflict`, depending on which row the lookup returns. It never replays another project's message, because the payload hash covers the project. Nothing is corrupted.
9. **Historical cursor data.** 006 guarantees order from cutover on. It does not repair existing data. In the production-copy rehearsal, before cutover, check `select seq, count(*) from events group by seq having count(*) > 1` (must return no rows) and `select count(*) from events where seq is null` (must return 0). If not, decide on a repair before deploying.
10. **Quiet window.** 006 takes `ACCESS EXCLUSIVE` on `events` *first* and holds it until it commits. Every reader and writer of `events` waits during that time, which is milliseconds on a small table. Acquiring the lock is bounded by `MIGRATE_DDL_LOCK_TIMEOUT_MS`. If it times out, re-run it; nothing is left half-applied. Measure the hold time in the rehearsal.
11. **After deploy:** `whoami` and a send/read round trip from one identity, plus a check of the Railway logs for lock-timeout errors.

## Pre-deploy checklist: R6 (`claude/relay-r6`)

R6 adds the project boundary for restricted agents (migration 007, `src/authz.ts`). Everything above still applies; R6 assumes 006 is already in place.

1. **Owner approval** for the deploy itself, and **dual independent review** of R6 first: it is the primary authorization boundary. Deploying R6 changes nothing for existing identities: every current agent stays `scope = 'all'`, the column's default.
2. **Rolling back past R6 removes the boundary.** Schema compatibility is not security: pre-R6 code runs fine on a 007 database, but it ignores `agents.scope` and `agent_project_access`, so every restricted agent becomes unrestricted the moment it serves traffic. Once any restricted credential exists (bearer token or OAuth grant), **disable those credentials before rolling back to code that doesn't enforce R6**: revoke the bearer credentials (`update agent_credentials set revoked_at = now() where agent_id in (select agent_id from agents where scope = 'restricted')`) and turn off OAuth (`OAUTH_ENABLED=false`, then revoke its grants). Re-enable them only after R6 enforcement is back.
3. **007 is additive only:** one column with a default, one new table and an index. It doesn't rewrite `events`, but it does hold `ACCESS EXCLUSIVE` on `agents` while the column is added and its check validated (item 18). Previously deployed code ignores both, so a rollback of the application leaves a working pair. Working, not secure: see item 2. Verified on 2026-11-29: the pre-R6 server at `08f13d7` served the full R6 test run against a database migrated through 007.
4. **Tests, on Postgres 18 (staging) before production:** `r6Test.ts` (63 checks), `r6ReviewTest.ts` (57), `migration009Test.ts` (10), the three contract tests, `raceTest.ts` and `poolSaturationTest.ts`. Done on 2026-11-29; see "Staging validation" below.
5. **Access changes** go through `npm run set-project-access` with database access. There is no HTTP endpoint for it. Grants never create projects, and a change applies to the agent's next request, because access is checked on every call and never cached in a token or session.
6. **Errors restricted agents see:** `not_found` for anything outside their projects, whether it exists or not; `tool_not_permitted` for tools their level doesn't allow; `recipient_not_permitted` when a message names a restricted recipient without participate access on that project, for any sender.
7. **Historical delivery grants nothing.** A receipt created while an agent had access stays in the database after access is removed, but `get_inbox`, `get_message`, `get_thread` and `ack_message` stop showing or changing it. That's tested.

### R6 review fixes (findings B1–B9) and migration 009

8. **What "observe" guarantees.** An observe-level read changes no project data, receipts or collaboration state: messages, events, projects, project state, handoffs, resolutions, grants, and credentials other than `last_used_at`. Authentication bookkeeping (`agent_credentials.last_used_at`, and for OAuth the grant's refresh counters) is the documented exception. `r6ReviewTest.ts` snapshots all of it, then compares.
9. **One scope policy (B1).** Bearer callers have read and write. An OAuth caller has read only with `relay.read`, and write only with both `relay.read` and `relay.write`: write-only counts as nothing. Without read, every tool except `whoami` returns `tool_not_permitted`. That check runs in front of every tool (`mcpServer.ts`) and again inside the tool functions.
10. **Restricted callers never see global sequence numbers (B2).**
    - `list_events` for a restricted caller pages by `project_seq`: per project, gap-free, assigned by the same commit-order trigger under the same lock. For that caller, `seq` and `since_seq` *mean* `project_seq`. The context watermark is also project-local.
    - Message responses (`send_message`, `get_thread`, `get_message`, `get_inbox`) carry no `seq` for restricted callers.
    - Unrestricted callers keep the global `seq` contract unchanged.
    - **Cursor domain.** Every `list_events` response says `cursor_domain: "global"` or `"project"`. Changing an agent's scope (`set-project-access restrict|unrestrict`) changes which one its cursors use, so every cursor it holds is invalid. Callers that pass `cursor_domain` back get `cursor_domain_changed` instead of a silently skipped page. A restricted cursor beyond the project's newest event gets `cursor_out_of_range`. In both cases, restart from `since_seq = 0` and de-duplicate by `event_id`. `set-project-access` prints this when it changes a scope. A caller that sends neither can still skip events after a scope change, so tell its operator.
11. **Message idempotency keys are per (agent, project) (B5).** Historical keys keep replaying in their own project after 009, and a key used in another project is free. That applies to unrestricted agents too: reusing a key in a second project now creates a second message, where before 009 it answered `idempotency_conflict`. Handoff keys stay per agent; restricted agents can't publish handoffs. `migration009Test.ts` checks this on pre-009 data.
12. **Structured references stay in their project (B4).**
    - `supersedes`, and `decision_ref` of type `handoff` or `message`, must point inside the same project, or the write fails.
    - Restricted readers get `null` for any such reference they can't see. That covers rows written before the rule existed, and event payloads.
    - `project_state` references name a field of the thread's own project, so they're always local. The field name is free text and isn't validated.
    - `source_session_id` on handoffs points at `sessions`, which has no project. Nothing writes sessions today, so it is always null. If sessions are ever written, restricted readers will need it filtered too.
    - **Out of scope by design:** `external` references and all free text (bodies, context, notes). An unrestricted agent can always copy information into a project a restricted agent reads. That's a trust assumption about unrestricted authors, not something access checks can enforce.
13. **Denials do equal work (B3).** Every by-ID read authorizes from one indexed metadata row before loading content. `r6ReviewTest.ts` compares a 151-message hidden thread with a missing ID. This removes the measured size-dependent signal; it isn't a constant-time guarantee. Known remaining differences, accepted: a forbidden existing ID costs one more indexed lookup (the access grant) than a missing one, and `get_inbox` reads a caller's historical receipts from revoked projects before filtering them out.
14. **Residual, accepted (owner decision, 2026-11-29):** the global commit-order lock means heavy event writing in one project slightly delays event writes in others. Write timing reveals no content, identifiers or counts. No per-project locking redesign.
15. **Provisioning is atomic (B9).**
    - `create-agent` requires `--scope all|restricted`. A restricted agent's scope, `--grant`s and first credential are written in one transaction, so no token exists before its restrictions do.
    - The scope check uses the agent row the upsert itself returns and locks (`src/provision.ts`, shared by both entry points). Two concurrent provisionings of one new identity with different scopes: the second waits for the first, sees its scope, refuses with `scope_mismatch` and issues nothing. A separate read before the upsert could pass during the other's transaction and issue a credential for the wrong scope (review finding, reproduced and tested).
    - `POST /admin/agents`, which is disabled unless `ADMIN_SECRET` is set, has the same rules.
    - Any caller object without an explicit `scope: "all"` is treated as restricted.
16. **Migration 009 locks.**
    - It locks `messages` first, then `events`, both `ACCESS EXCLUSIVE`, the same order a send takes them. Taking the full lock on `messages` at the start (rather than upgrading later) means no reader can slip in between and deadlock with the upgrade. A send already in flight finishes first instead of deadlocking with the migration. Staging's relay database applied the earlier version, which locked `events` first; that version is superseded and is validated only by its own runs.
    - **Drain traffic before 009** in production, including manual sessions: it holds both locks through the backfill and index build. With traffic, a reader that has touched `events` and then wants `messages` can still deadlock with it. Postgres aborts one side; 009 is one transaction, so if it is the one aborted, nothing is applied and it can simply be re-run.
    - Both are held until 009 commits, so every reader and writer of those tables waits. That's milliseconds on today's volume; measure it in the production-copy rehearsal.
    - `lock_timeout` bounds only acquisition, not the backfill.
17. **Rollback after 009.**
    - 009 adds a column and changes the message key constraint. Production `196b2b3` runs on it: it checks keys before inserting, and the trigger fills `project_seq`.
    - The R4/R5 branch uses `ON CONFLICT DO NOTHING` without a target, so it also runs on it. A named target would be an error once the old constraint is gone, and would break sends.
    - After a rollback, a key that exists in two projects makes older code either replay its own project's row or answer `idempotency_conflict`, depending on which row its unordered lookup returns. Never a replay of the wrong project's message, because the payload hash covers the project. Rehearse rollback on data with cross-project key reuse.
    - Reversing 006 is not possible after 009 (R4/R5 item 7).
    - Rolling back past R6 still removes the boundary (item 2).
    - Verified 2026-11-29: on a database migrated through 009 by `4785e56`, both `29cdd94` (R4/R5) and `196b2b3` (production) pass acceptance, testNewTools, concurrency and pool saturation. Every event got a unique `project_seq` from the trigger. Before the fix, `708555b` failed its first send with "no unique or exclusion constraint matching the ON CONFLICT specification".
18. **Rollback order when restricted credentials exist (B8):**
    1. Freeze issuance: no new credentials or OAuth grants, and no scope changes.
    2. Revoke restricted bearer credentials, and OAuth grants plus `OAUTH_ENABLED=false`. Verify that none still authenticate.
    3. Drain in-flight requests.
    4. Only then let code without R6 enforcement serve traffic.

    007 itself holds `ACCESS EXCLUSIVE` on `agents` while it adds the column and validates its check. Every authenticated request reads `agents`, so requests queue for that time; measure it in the rehearsal.

## Staging validation (Postgres 18)

Staging is the separate Railway project `agent-relay-staging`: its own Postgres 18.7, relay and domain, with no shared variables or data. `ops/staging-suite.sh` runs inside it as the `suite-runner` service, pinned to one commit. Each run creates a throwaway database on the staging server, migrates it from empty, starts the relay locally, generates in-memory test tokens (never logged), runs every suite present at that commit, then drops the database and exits. It refuses to run outside the staging project or against any host other than `postgres.railway.internal`. Its exit status is non-zero if the migration or any suite fails, and the throwaway database is dropped however the run ends.

| Date | Commit | Server | Migrations | acceptance | testNewTools | concurrency | raceTest | poolSaturation | r6Test |
|---|---|---|---|---|---|---|---|---|---|
| 2026-11-29 | `08f13d7` (R4/R5) | PG 18.7 | 001–006 from empty | 10/10 | 17/17 | 5/5 | 23/23 | 5/5 | not at this commit |
| 2026-11-29 | `18b659e` (R6) | PG 18.7 | 001–007 from empty | 10/10 | 17/17 | 5/5 | 23/23 | 5/5 | 63/63 |
| 2026-11-29 | `81a9d33` (OAuth) | PG 18.7 | 001–008 from empty | 10/10 | 17/17 | 5/5 | 23/23 | 5/5 | 63/63 |

Upgrade rehearsal: the staging relay was moved from `196b2b3` (the code production runs) to `18b659e` on a database already at 005. It applied 006 and 007 in about 50 ms and passed its health check. That shows the upgrade path works on Postgres 18. It doesn't show how the migrations behave on production's data volume and history: staging had almost no rows. **The rehearsal against a restored copy of production (R4/R5 checklist item 4) is still an open deployment gate.**

Staging identities (staging only, never used in production): `stg-claude-a` and `stg-claude-b` (unrestricted, one bearer credential each), and `stg-gpt` (restricted, kind `gpt`, no credential yet, `participate` on project `fs-staging`). Tokens were generated outside Railway, and only their SHA-256 hashes were sent to staging. Before inserting anything, the seed step checked the target: the staging project, server version 18, database `railway`, 7 migrations, no existing agents.

### Staging credentials: rotation, not storage

Staging bearer tokens are disposable. Nothing depends on keeping a copy. If the plaintext is lost or suspected exposed, mint new tokens and reseed; the previous `staging-seed` credentials for those agents are revoked in the same transaction.

1. Locally: `node ops/mint-staging-tokens.mjs <outfile> stg-claude-a stg-claude-b`. This writes the plaintext to `<outfile>` (mode 600; keep it in a password manager if you want it to outlive the machine) and prints a `SEED_HASHES` value.
2. On the staging `suite-runner` service, set `SEED_HASHES` to that value and `SUITE_B64` to `base64 -w0 ops/staging-seed.sh`. The service redeploys and runs the seed step once, then exits.
3. Check the `SEED` lines in its log. It refuses to run outside `agent-relay-staging`, against any host other than `postgres.railway.internal`, on anything but Postgres 18, or on a database that isn't migrated through 007. It logs the target before writing.
4. Set `SEED_HASHES` back to empty, and `SUITE_B64` back to `ops/staging-suite.sh`.

Only hashes ever reach Railway. Production credentials are never created this way.

## OAuth front door (`claude/relay-oauth`, migration 008)

Off unless `OAUTH_ENABLED=true`. With it off, `/authorize`, `/token`, `/register`, `/revoke`, `/.well-known/*` and `/owner/*` don't exist, and OAuth access tokens are rejected. Bearer agents are unaffected either way.

**Configuration** (all required when enabled; startup refuses otherwise):

| Variable | Value |
|---|---|
| `OAUTH_BASE_URL` | The relay's public https origin, e.g. the staging domain |
| `OAUTH_AGENT_ID` | The one agent every grant resolves to (`stg-gpt` on staging). It must exist and be `scope = 'restricted'`; startup refuses otherwise, and requests fail closed if it's ever unrestricted. Grants, codes and refreshes are bound to it and to `OAUTH_BASE_URL`'s `/mcp`: after changing either, existing grants stop working (access and refresh refused). Revoke them anyway so the owner page is accurate. |
| `OAUTH_FINGERPRINT_KEY` | 32+ random characters; keys the `x-openai-session` fingerprints. Sealed variable. |
| `OAUTH_REDIRECT_HOSTS` | Default `chatgpt.com`. Exact hosts a registered client may redirect to. |
| `OAUTH_REDIRECT_URIS` | **Set in production.** Comma-separated exact callback URIs (ChatGPT's connector callback). When set, only these are accepted, at registration, at consent approval and on every later use of a stored client; each must still be https. Without it, any https path on an allowed host is accepted. Tightening it retires clients registered under the looser rule. |
| `OAUTH_ALLOW_LOOPBACK_REDIRECTS` | Tests only. Startup refuses it unless `OAUTH_BASE_URL` is localhost. |
| `OAUTH_REFRESH_REUSE` | Default `strict`. See below. |
| `OAUTH_OWNER_RATE_LIMIT` | Default 120 requests per 15 minutes per address on `/owner`. |

**Enabling, in order:**
1. Deploy with the flag off and confirm 008 applied.
2. Set the variables above and `OAUTH_ENABLED=true`. Check the log for `oauth enabled for agent …`. (The owner pages only exist with the flag on, so this comes before enrollment. Until a passkey is enrolled, no consent can be approved, so nothing can connect.)
3. Install an enrollment code. On `<base>/owner/enroll`, tap **Generate code**: the code is created in the browser and stays in that tab, and the page shows its SHA-256. Install the hash with `npm run owner-code enroll -- --hash <sha256>` (database access required; single use, valid 15 minutes from installation). On Railway the CLI refuses to mint a plaintext code.
   - **Where the code travels:** nowhere until redemption. At redemption, the browser sends it in the JSON body of `/owner/enroll/options` and again of `/owner/enroll/verify`, over HTTPS. Railway's edge terminates TLS, so it passes through Railway's proxy in transit, but in a request body, which Railway's HTTP logs don't record. The relay hashes it on arrival and uses only the hash. It is never stored, logged, echoed in an error, or put in a URL. The OAuth test scans the server log and every table for it. (`owner-code` without `--hash` prints a plaintext code; it refuses to on Railway and is for local use only.)
4. Back on `<base>/owner/enroll` (same tab), create the passkey. Repeat with a new code for each device you'll approve from, unless your passkeys sync.
5. Add the connector in ChatGPT with `<base>/mcp`. Consent opens `<base>/owner/consent` and needs a passkey every time, including reconnects.

**Revoking:** use the owner page (`<base>/owner/`, passkey sign-in) for one grant or all. If the page is unavailable, `npm run oauth-grants revoke-all`. Either takes effect on the next request. A request already admitted finishes with the access it had when it started.
- **Revoke all** ends every live grant *and* every approved-but-unexchanged authorization code and pending consent request, in one transaction serialized with approval and code exchange. An approval or exchange already in flight is either finished first (and revoked) or starts afterwards. Nothing approved before revoke-all can create a grant after it.
- **Registration capacity:** at most 50 registered clients, enforced under a lock. Hourly cleanup revokes grants idle for 30 days even if their client never calls again, deletes revoked grants 30 days after revocation (their history stays in `audit_log`), and deletes a client with no grants left 30 days after its last use. To free a slot now: `npm run oauth-grants remove-client <client_id>`. It removes the client with its grants, tokens, unexchanged codes and pending requests in one transaction, serialized with approval and code exchange like revoke-all. Cleanup is one transaction under the same lock, so the two never interleave.

**Recovery** (lost or compromised passkeys): generate a code on `/owner/enroll`, install its hash with `npm run owner-code recover -- --hash <sha256>`, then create the new passkey. This revokes every existing passkey, every owner session and every other outstanding enrollment or recovery code. It also revokes every OAuth grant, unexchanged code and pending request, because anything the old passkeys approved can't be trusted. Reconnect ChatGPT afterwards.

**What a consent grants.** *Observe*: read only, nothing changed. *Participate*: read, send direct messages, and mark its own received messages as pulled or acknowledged. Either way, access follows the identity's R6 project grants at the time of each request, so later grant changes apply to existing connections; the consent page lists the projects as of approval. A client's name on the consent page is what the client registered, not verified; the return host is checked against the redirect policy.

**Owner page protections.** Every owner write, including logout and deny, needs the same-origin `x-relay-owner` header. A consent approval needs a passkey session that's still valid at approval time and a fresh assertion bound to the request, the level and that session. Removing any passkey ends all owner sessions. WebAuthn challenges, codes, tokens and sessions are stored only as SHA-256 hashes. OAuth `state` and redirect URIs are stored as given (protocol data, not secrets). Consent request handles travel in the consent page URL and authorization codes in the callback URL, as OAuth requires; both are single use and short-lived (10 minutes, 60 seconds), and codes are PKCE-bound.

**Idle expiry** counts from the last successful tool call, any tool including `whoami`. A request that crosses the 30-day line while running can't revive the grant.

**Audit.** A failed audit write is logged and never blocks or undoes the action it records; revocation runs before its audit entry.

**Staging fault injection** (`STAGING_FAULT_DROP_SEND_RESPONSES`) is active only with `RELAY_ENVIRONMENT=staging` *and* an `OAUTH_BASE_URL` whose host contains `staging` (or localhost, for tests). Otherwise it is ignored with a startup error line. Each drop is consumed when a `send_message` is dispatched, whether or not it succeeds. **Production must not set either variable.**

**Refresh reuse policy: strict, with evidence.** With five concurrent refreshes of one token, exactly one rotation succeeds. Under `strict`, the others count as reuse and end the grant, so ChatGPT would show "connection expired" and need a passkey reconnect. The OAuth spike saw 16 sequential refreshes and no concurrent ones. Staging tracks `refresh_count` and `last_refresh_at` per grant. If live use shows concurrent refreshes ending grants, the documented alternative is `OAUTH_REFRESH_REUSE=reject_only` (refuse the duplicate, keep the grant). That's a separate decision; it's not the default.

**Rollback:**
- 008 is additive. The R6 application (`a065d0f`) passes its contract, R6 and pool tests on a 008 database (verified 2026-11-29).
- Rolling back to code without OAuth disables OAuth logins, but restricted bearer credentials are unaffected.
- Rolling back past R6 is a different matter: first revoke OAuth grants (`npm run oauth-grants revoke-all`) and turn the flag off, as the R6 checklist says.

**OAuth suite on Postgres 18:** `test/oauthTest.mjs` (133 checks after the security review fixes; 120 at `4deda9b`, 117 at `289d590`) on staging's PG 18.7, run by the `browser-suite-runner` service (`ops/Dockerfile.browser-suite`, Chromium with a virtual passkey). Concurrent-refresh outcome: one winner, and the grant is ended under `strict`.

**Staging:** OAuth enabled on 2026-11-29 for `stg-gpt`, `OAUTH_REFRESH_REUSE=strict`, fault injection disarmed (`STAGING_FAULT_DROP_SEND_RESPONSES=0`).

**Live ChatGPT validation on staging:** passed 2026-11-30 at `4deda9b` (six surfaces, Project context, boundary, ambiguous write with ChatGPT's own automatic retry replayed by idempotency, revoke/deny/reconnect).

**Not yet done:** re-check of the security review fixes (including a live reconnect, since the code exchange now requires the exact `redirect_uri`), and the production-data migration rehearsal.
