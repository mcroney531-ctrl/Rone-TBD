# Full Spectrum infrastructure deployment workstream — CLOSED 2026-12-13

Closed by the strategic reviewer (via Rone) on acceptance of Stage 2 (865ae01) and the
connector-check deletion (00:31 UTC). Next phase: real collaboration through the relay in
full-spectrum. No further hardening, permission expansion or execution-bridge work under
this workstream.

## Gates and records (branch claude/relay-rehearsal)

| Gate | Record |
|---|---|
| Backup infrastructure and acceptance | backup records (claude/relay-backup, 9f5704b) |
| Verified production restore drill | be0d008 |
| Production-data migration rehearsal | 2e21e7a, 2810b73 |
| R4/R5 de00d8a | c36cd8d |
| R6 8d78ec8 | cbdbfbb |
| OAuth 02bb57b deployed disabled | 43d668b |
| SSH observation (closed, explained dashboard activity) | ssh-observation-2026-12-12.md |
| OAuth enablement Stage 1 | 4d1c345, 262b975 |
| Owner passkey enrollment | f1fb521, 3ce487c |
| Stage 2 GPT connector | 865ae01 |

## Production state at close

- Project agent-relay-cockpit, environment production. Services: relay, Postgres,
  relay-backup (nightly 08:17 UTC), relay-backup-manual. No temporary services; nothing staged.
- relay: 02bb57b, deployment 4341785e (SUCCESS since 2026-12-12 23:16:28). Tracks branch
  claude/new-session-zsxymr (a push there deploys). Migrations 001-009 applied.
- OAuth on for agent chatgpt; OAUTH_REDIRECT_URIS exact
  https://chatgpt.com/connector/oauth/TJ3do2SPms6r; OAUTH_REDIRECT_HOSTS chatgpt.com;
  refresh reuse strict; OAUTH_FINGERPRINT_KEY sealed; no loopback, RELAY_ENVIRONMENT or
  staging fault variables.
- Identities: claude-a, claude-b, claude-c, codex-gpt (scope all, bearer); chatgpt
  (restricted, participate full-spectrum only, OAuth grant 5e8651c8, no bearer credential);
  ops-r6-check (restricted, no grants, no credentials).
- One OAuth client (ChatGPT), one grant. One owner passkey ("phone").
- Test residue left by decision: fs-ops-checks, fs-ops-boundary, ops-r6-check.
