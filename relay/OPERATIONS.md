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
2. **Production Postgres version.** Production runs **Postgres 18**. The suites now pass on Postgres 18.7 in staging (see "Staging validation" below). The production-copy rehearsal in item 4 is still required.
3. **Sequence state.** In production, check `select increment_by, cache_size, cycle, last_value from pg_sequences where sequencename = 'events_seq_seq'` and `select max(seq) from events`. Migration 006 checks the same conditions and refuses if they fail. Look first so a refusal isn't a surprise.
4. **Rehearsal.** Restore a copy of production into a throwaway database. Run `npm run migrate`, then `raceTest.ts`, `poolSaturationTest.ts` and the three contract tests against it.
5. **Order.** Railway's start command is `npm run migrate && npm start`, so 006 runs automatically when the new deployment starts, before it serves traffic. The new code needs no schema change to run, but the commit-order guarantee only exists once 006 is applied.
6. **Rollback does not roll back the database.** If the new deployment fails after 006 has committed (for example, the app fails its health check), Railway keeps or restores the *previous application*, but the database stays migrated. So the deployed application must work against a post-006 database. Before deploying, re-verify this for whatever revision is actually deployed at the time: run its contract tests and `poolSaturationTest.ts` against a throwaway database migrated through 006. Verified on 2026-11-28 for `196b2b3`: on a database with 001 to 005 applied by its own runner and 006 by the new runner, its acceptance (10), testNewTools (17), concurrency (5) and pool-saturation tests all pass. 154 events were written, with no null or duplicate `seq`. Old code inserts events without `seq`, and the trigger assigns it.
7. **006 has no down-migration.** If it ever had to be reversed, restore the column default (`alter table events alter column seq set default nextval(pg_get_serial_sequence('events','seq'))`), drop the trigger and function, and delete the `schema_migrations` row. Do that only with the owner's approval.
8. **Quiet window.** 006 takes a brief `ACCESS EXCLUSIVE` lock on `events` to drop the column default, bounded by `lock_timeout`. If it times out, re-run it. Nothing is left half-applied.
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
| `OAUTH_AGENT_ID` | The one agent every grant resolves to (`stg-gpt` on staging). It must exist and be `scope = 'restricted'`; startup refuses otherwise, and requests fail closed if it's ever unrestricted. |
| `OAUTH_FINGERPRINT_KEY` | 32+ random characters; keys the `x-openai-session` fingerprints. Sealed variable. |
| `OAUTH_REDIRECT_HOSTS` | Default `chatgpt.com`. Exact hosts a registered client may redirect to. |
| `OAUTH_REFRESH_REUSE` | Default `strict`. See below. |
| `OAUTH_OWNER_RATE_LIMIT` | Default 120 requests per 15 minutes per address on `/owner`. |

**Enabling, in order:**
1. Deploy with the flag off and confirm 008 applied.
2. Install an enrollment code. On `<base>/owner/enroll`, tap **Generate code**: the code is created in the browser and stays in that tab, and the page shows its SHA-256. Install the hash with `npm run owner-code enroll -- --hash <sha256>` (database access required; single use, valid 15 minutes from installation). On Railway the CLI refuses to mint a plaintext code.
   - **Where the code travels:** nowhere until redemption. At redemption, the browser sends it once in the JSON body of `/owner/enroll/options` and `/owner/enroll/verify`, over HTTPS. Railway's edge terminates TLS, so it passes through Railway's proxy in transit, but in a request body, which Railway's HTTP logs don't record. The relay hashes it on arrival and uses only the hash. It is never stored, logged, echoed in an error, or put in a URL. The OAuth test scans the server log and every table for it.
3. Set the variables above and `OAUTH_ENABLED=true`. Check the log for `oauth enabled for agent …`.
4. Back on `<base>/owner/enroll` (same tab), create the passkey. Repeat with a new code for each device you'll approve from, unless your passkeys sync.
5. Add the connector in ChatGPT with `<base>/mcp`. Consent opens `<base>/owner/consent` and needs a passkey every time, including reconnects.

**Revoking:** use the owner page (`<base>/owner/`, passkey sign-in) for one grant or all. If the page is unavailable, `npm run oauth-grants revoke-all`. Either takes effect on the next request.

**Recovery** (lost passkeys): generate a code on `/owner/enroll`, install its hash with `npm run owner-code recover -- --hash <sha256>`, then create the new passkey. This revokes every existing passkey and owner session.

**Refresh reuse policy: strict, with evidence.** With five concurrent refreshes of one token, exactly one rotation succeeds. Under `strict`, the others count as reuse and end the grant, so ChatGPT would show "connection expired" and need a passkey reconnect. The OAuth spike saw 16 sequential refreshes and no concurrent ones. Staging tracks `refresh_count` and `last_refresh_at` per grant. If live use shows concurrent refreshes ending grants, the documented alternative is `OAUTH_REFRESH_REUSE=reject_only` (refuse the duplicate, keep the grant). That's a separate decision; it's not the default.

**Rollback:**
- 008 is additive. The R6 application (`a065d0f`) passes its contract, R6 and pool tests on a 008 database (verified 2026-11-29).
- Rolling back to code without OAuth disables OAuth logins, but restricted bearer credentials are unaffected.
- Rolling back past R6 is a different matter: first revoke OAuth grants (`npm run oauth-grants revoke-all`) and turn the flag off, as the R6 checklist says.

**OAuth suite on Postgres 18:** `test/oauthTest.mjs` passed 117/117 at `289d590` on staging's PG 18.7, run by the `browser-suite-runner` service (`ops/Dockerfile.browser-suite`, Chromium with a virtual passkey). Concurrent-refresh outcome: one winner, and the grant is ended under `strict`.

**Staging:** OAuth enabled on 2026-11-29 for `stg-gpt`, `OAUTH_REFRESH_REUSE=strict`, fault injection disarmed (`STAGING_FAULT_DROP_SEND_RESPONSES=0`).

**Not yet done:** the live ChatGPT validation on staging, dual independent review of this branch, and the production-data migration rehearsal.
