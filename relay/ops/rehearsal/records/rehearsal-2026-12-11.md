# Production-data migration rehearsal, 2026-12-11

Result: **PASS, 9 of 9 phases, 0 failures.** No production data, relay or OAuth setting was changed.
Sanitized from Railway's log API: counts, timings and hashes only.

## Setup
- **Pre-migration backup:** `pre-migration/2026-12-11T06-11-01Z_96a6cf73.tar.age`, taken by `relay-backup-manual`.
  - Pinned with a fresh deploy. The deployed commit, from the deployment record, is `9f5704b88141c8e4e8783983a45e1e6a1285adae`.
  - Dumped 327,694 bytes (tables=11, rows=640, migrations=5). Verified, uploaded (sha256 a78e3d7e…6e911d), read back and matched.
- **Isolated project `agent-relay-rehearsal`:** no public domain; Postgres 18.7 (`postgres-ssl:18`, same image as production).
- **Restore:** drill mode at 9f5704b, with the owner hand-off as in the drill.
  - Provenance verified: signed by the backup job, the selected backup, server 18.6.
  - Counts (629 rows), migrations (5), sequence invariant and schema verified.
  - `agent_credentials` was removed inside the restore transaction. No relay touched the data before that.
- **Runner:** `relay/ops/rehearsal/` at cb6f0c7, harness sha256 `d1be63ab9c8a6b4f` (matched in every phase log).
  - One candidate build per phase.
  - Refuses to run outside the rehearsal project, against any host but its Postgres, on anything but PG 18, or on a base that isn't a verified drill restore with zero credentials.
  - Tests use rehearsal-only tokens, created per run and never logged.

## Baseline (restored production at 005, commit 59310aa)
- **Row counts:** agents=4, events=336, messages=105, message_receipts=105, handoffs=41, projects=7, project_state=7, thread_resolutions=19, sessions=0, agent_credentials=0 (stripped).
- **Sequence state:** `events_seq_seq` increment=1, cache=1, no cycle, last_value=336, is_called=true. Next value 337 > max(seq)=336.
- **Historical cursor checks (R4/R5 item 9):** duplicate seq = 0, null seq = 0.
- **Message keys:** none reused across projects. No production message uses a suite fixture key.
- **Fingerprints:** events=5acc6d3f…0679e7, messages=f0c03ff8…488e9b92, agents=48fabaa1…cde8da07.

## Migrations on the main line (the production order)

| Step | Commit | Migration time | Longest wait seen by a read of the locked tables |
|---|---|---|---|
| R4/R5 | de00d8a | 006: 9 ms | events 8.9 ms |
| R6 | 8d78ec8 | 007: 17 ms, 009: 17 ms | events 14.7 ms, messages 14.8 ms, agents 11.5 ms |
| OAuth | 02bb57b | 008: 32 ms | events 28.4, messages 29.8, agents 48.8 ms (008 only creates tables; this is the noise ceiling of the probe during migrator start-up) |

- The migrator process itself, including npm and node start-up, took 0.7–1.2 s per step.
- The probes read each table every ~2 ms on separate connections. A wait is bounded by the sampling interval plus query time.

After every step:
- Historical rows were **identical** to the restored base: the same three fingerprints.
- The sequence invariant held, and the commit-order trigger was present with no default on `seq`.
- After 009, `project_seq` had no nulls and no duplicates, and was gap-free per project in seq order (5 projects with events). The key constraint became `messages_agent_project_idempotency_key`.

## Suites (each on a throwaway clone of the main line at that checkpoint)

| Checkpoint | Code | acceptance | testNewTools | concurrency | raceTest | poolSaturation | pgError | r6Test | r6Review | m006 | m009 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| post-006 | de00d8a | 10/10 | 17/17 | 5/5 | 42/42 | 5/5 | 21/21 | – | – | 12/12 | – |
| post-009 | 8d78ec8 | 10/10 | 17/17 | 5/5 | 42/42 | 5/5 | 21/21 | 63/63 | 61/61 | 12/12 | 10/10 |
| post-008 | 02bb57b | 10/10 | 17/17 | 5/5 | 42/42 | 5/5 | 21/21 | 63/63 | 61/61 | 12/12 | 10/10 |

Relay error lines: 0 at every checkpoint. Every event written after the restore got a unique seq above 336, with no nulls.

## Cursor continuity through the API
- **post-006 (de00d8a):** `list_events` from cursor 0 returned every event of every project, complete and in order (46 projects including suite data, 1,875 events). A new write landed above the previous maximum.
- **Final, post-008 (02bb57b, OAuth off):** every event of all 7 production projects, 336 events, complete and in order, global cursor domain. A new write landed at seq 337.

## Authorization boundary on production data (8d78ec8)
Restricted agent `reh-r`: observe on production project 1, participate on a rehearsal project.
- It paged the allowed project's full history by `project_seq` 1..5 (cursor domain `project`).
- The other production project returned `not_found` for each of:
  - `list_events`
  - `get_project_context`
  - `get_message` (on a real message there)
  - `get_thread`
  - `send_message`
- A nonexistent message returned the same `not_found`.

## Rollback paths

| Path | Result |
|---|---|
| R4/R5 → production code (59310aa) on post-006 | Suites 10/17/5/5/13 pass; old code's events get seq from the trigger, unique and above 336 |
| 006 schema reversal (owner-approval path, before 009 only), then 59310aa | Reversal SQL applied in one transaction; ledger back to 005; same suites pass |
| R6 → R4/R5 (de00d8a) on 009, B8 order | Restricted bearer credential revoked first, then refused by code without R6 (`invalid_or_revoked_token`); unrestricted still works. Retrying a key reused across two projects: project 1 replayed its own message, project 2 got `idempotency_conflict`, never the other project's message. Suites pass (raceTest 42/42); every old-code event got a unique `project_seq` |
| R6 → production code (59310aa) on 009, B8 order | Same results; suites pass |
| OAuth → R6 (8d78ec8) on 008 | Suites incl. r6Test 63/63 and r6Review 61/61 pass |
| OAuth prerequisite: `oauth-grants revoke-all` | One synthetic client, grant, code and pending request seeded. Output "revoked 1 grant(s), 1 unexchanged code(s), 1 pending request(s)"; live grants, codes and pending all 0 afterwards |

## OAuth cleanup timing
`purgeExpired` on the migrated production copy took 50.7, 59.3 and 54.5 ms. There's no OAuth data in production yet, so this is a floor.

## Final deployment smoke (02bb57b, OAUTH_ENABLED unset)
- `whoami` (rehearsal-only token), `get_inbox`, full `list_events` and `send_message` all ok.
- `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/authorize`, `/token`, `/register` and `/owner/` all returned 404.
- The relay log does not report OAuth enabled.

## Limitations
- Production is small (336 events, 105 messages), so these timings are production-size, not a load test.
- The OAuth cleanup was timed with empty OAuth tables.
- The lock probes measure read waits. Writes wait on the same locks.
- The suites authenticate as rehearsal credentials attached to the suite identities claude-a, claude-b and codex-gpt, which also exist in production. This happened only on clones.
- No restricted credentials or OAuth grants exist in production today. The B8 revocation step is therefore a no-op until one is issued; it was rehearsed with a synthetic restricted agent.

## Teardown and close (2026-12-11)
- Rone deleted the projects `agent-relay-rehearsal` and `restore-drill-2026-12-11`, plus the earlier synthetic `backup-drill-r5` and `backup-image-check`.
- Railway's API still returns the four project records (deleted-project retention), but none has a live deployment. Every service, both Postgres instances included, is REMOVED.
- The restore jobs delete their `drill/` uploads after verifying them.
- The rehearsal was accepted. The workstream is closed.

## Conditions carried into the production deployments (accepted with the rehearsal)
1. **Cursor continuity from an existing pre-migration cursor.** After each deploy, a consumer continues `list_events` from a cursor it held *before* the migration. It must receive exactly the events written after that cursor, in order, with none missing. A fresh cursor of 0 alone is not enough.
2. **Mandatory gate before any rollback to code without R6 enforcement,** even while it is a no-op. All of the following must hold:
   - Restricted credential issuance is disabled: no `create-agent --scope restricted`, no `set-project-access restrict` and no OAuth grants.
   - `OAUTH_ENABLED` is off.
   - No active restricted credential exists. The two checks below must return 0:
     ```sql
     select count(*) from agent_credentials c join agents a using (agent_id) where a.scope = 'restricted' and c.revoked_at is null;
     select count(*) from oauth_grants where revoked_at is null;  -- once 008 exists
     ```
   - Only then may code without R6 enforcement serve traffic.
