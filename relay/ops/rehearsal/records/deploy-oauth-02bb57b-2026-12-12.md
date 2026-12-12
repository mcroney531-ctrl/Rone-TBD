# Production deployment: OAuth at 02bb57b, OAuth disabled, 2026-12-12

Result: **ACCEPTED.** Every acceptance condition passed. OAuth is deployed but not enabled. The rollback to R6 stays available.

| Step | Evidence |
|---|---|
| Prerequisite | The `r6-live-check` service was deleted (staged by Rone, applied 2026-12-12 ~18:40 UTC). The API lists only relay, Postgres, relay-backup and relay-backup-manual. |
| Pre-deploy cursor (`claude-a`) | `fs-ops-checks` highest seq 344 (the R6 restricted-check message, actor `ops-r6-check`). |
| Config | The relay has no `OAUTH_*` variables and none of the staging fault variables (`RELAY_ENVIRONMENT`, `STAGING_FAULT_*`). It has only `DATABASE_URL` and `NODE_ENV`, plus Railway's own. |
| Pre-migration backup | `pre-migration/2026-12-12T18-43-36Z_3498bc09.tar.age`. Deployed commit 9f5704b, confirmed from the deployment record. 12 tables (R6's `agent_project_access` included), 665 rows, migrations=8. Verified, uploaded (sha256 58f6dcee…177c939b), read back and matched. |
| Deploy | Fast-forward of `claude/new-session-zsxymr` from 8d78ec8 to 02bb57b (no force). Railway deployment f31ed57a, SUCCESS, 18:46:44 UTC. |
| Migration | Log: `skip (already applied)` 001–007 and 009, `applying: 008_oauth.sql`, `migrations complete`, `agent-relay listening on :8080`. No `oauth enabled` line. |
| OAuth and owner endpoints (public URL) | 404 for GET `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/authorize`, `/owner/`, `/owner/enroll`, `/owner/consent`; and POST `/token`, `/register`, `/revoke`, `/owner/enroll/options`. Unauthenticated POST `/mcp` returns 401 with no WWW-Authenticate pointer to OAuth metadata. |
| Existing bearer auth and messaging (`claude-a`, project-scoped) | `whoami` → `claude-a`, scope `all`. `send_message` in `fs-ops-checks`: message seq 111, replayed false. Own receipt `pulled`. Present in `get_inbox` for `fs-ops-checks` (5 messages, all from that project). |
| Existing cursor continuity | `list_events fs-ops-checks since 344`, `global`: 345 message.sent, 346 receipt.updated, 347 receipt.updated, then an empty page. From 0: 14 events (11 before plus 3 new). |
| Project authorization boundary | `oauth-live-check` at 02bb57b ran the same R6 script (sha256 85b8b8ee…): **19 checks, 0 failures**. Restricted `ops-r6-check`, participate on `fs-ops-checks` only, token in memory only. `project_seq` 1..14 gap-free in the `project` domain; send without global seq; continuation 14 → 15; `cursor_out_of_range`; `not_found` for every route into `fs-ops-boundary` and a nonexistent project or ID; nothing written there. Credential revoked, grant removed, token refused (401). Active restricted credentials 0 before and after. |
| No OAuth issuance | Read-only count, all 0: oauth_clients, oauth_pending_requests, oauth_grants, oauth_codes, oauth_access_tokens, oauth_refresh_tokens, oauth_grant_sessions, owner_passkeys, owner_enrollment_codes, owner_sessions, webauthn_challenges, audit_log. |
| Soak (30 min, 18:46:44–19:18 UTC) | Deployment SUCCESS, no restarts, no deploy-log lines after start-up (no crashes, lock timeouts, database or startup errors, no `oauth enabled`). `/healthz` 200 at start and end. HTTP log: every MCP call 200/202. The only other statuses were expected: the 404s from the endpoint checks, the 401s for unauthenticated `/mcp` and the revoked token, and the SDK's optional `GET /mcp` probe (404). |

**Rollback:** Railway rollback to R6 deployment 3a1b58e7 (8d78ec8). 008 is additive, and R6 passes its suites on a 008 database (rehearsed). Rolling back past R6 requires the mandatory gate: issuance disabled, `OAUTH_ENABLED` off and grants revoked (`npm run oauth-grants revoke-all`), zero active restricted credentials, then drain.

**Residue:** test messages in `fs-ops-checks`; the `ops-r6-check` agent (restricted, no active credential, no grant); the `fs-ops-boundary` fixture.

**Cleanup pending:** delete the `oauth-live-check` service (Rone stages it, Claude applies it).
