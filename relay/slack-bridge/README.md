# relay-slack-bridge

One-way, observational relay → Slack visibility (pilot #2, plan r4 `5e642d72e5537034527332a3ebeac42d`).
A single outbound worker reads one project's events through the project cursor with an
**observe-only restricted identity**, fetches each message, and posts it to one private Slack
channel. Slack has no way to send anything back. The relay never calls the bridge and keeps
working when Slack or the bridge is down. Slack is a lossy view; the relay is authoritative.

## Configuration

| Variable | |
|---|---|
| `RELAY_URL` | Relay MCP endpoint, e.g. `https://<relay>/mcp` |
| `RELAY_TOKEN` | Sealed. Bearer for the observe-only identity (owner-generated; only its SHA-256 is provisioned) |
| `PROJECT_ID` | The one project to mirror |
| `SLACK_BOT_TOKEN` | Sealed. Bot token, scopes `chat:write` + `groups:history` only |
| `SLACK_CHANNEL` | Private channel ID |
| `START` | First run only: `backfill` (from the first event) or `now` (from deploy time). Owner decision O1 |
| `STORE_DIR` | Volume mount for the SQLite store and the worker lock (default `/data`) |
| `POLL_MS` | Default 5000 |
| `ALERT_MENTION` | Optional Slack user ID (e.g. `U0123ABCD`) mentioned in the stop alert |
| `DRY_RUN` | `1`: render the project's full history and log `PREVIEW {...}` statistics (counts, chunking, redaction hits, flagged IDs). Posts nothing, writes no cursor, logs no content |
| `VERIFY_ON_START` | `1`: after catching up, compare every relay message against Slack and log `VERIFY {...}` |

Run as **one replica** with a volume at `STORE_DIR`. The worker holds an exclusive lock on
`worker.lock.db` for its lifetime; a second worker on the same store exits with code 3.

## Delivery semantics

Each relay message becomes one or more outputs (long bodies are split into chunks, chunks 2+
in the first chunk's thread). Each output moves `planned → sending → confirmed`, or `held`.
`sending` is saved before the Slack call. Every Slack post carries metadata with a unique
output key.

- Connection refused / DNS failure (never sent) and 429 (honouring `Retry-After`): retried.
- Timeout or 5xx after the request may have been accepted, or a restart finding `sending`:
  one bounded lookup by metadata key. Found → `confirmed`. Not found → `held` and the worker
  stops. It never resends on its own. If Slack can't be read for the lookup, the output stays
  `sending` and the lookup is retried later.
- The cursor advances, in one transaction with the event record, only after all of a
  message's outputs are confirmed. Other event kinds advance it directly.

## Startup self-check

With its real credential the worker confirms it is read-only and blind to other projects
(`get_inbox` and `update_project_state` refused, a foreign project `not_found`, its own
project readable) and logs `SELFCHECK ...`. Anything else stops it.

## Stop conditions (worker blocks; `/health` returns 503; log line `ALERT bridge blocked: …`)

Cursor gap or `cursor_out_of_range` / `cursor_domain_changed`; a missing message or thread
root; Slack auth/config errors or any rejected post; a held output; an unrestricted relay
identity or a failed self-check; a store belonging to another project; a first run without
`START`. On the first stop the worker posts one alert in its channel (mentioning
`ALERT_MENTION` if set); if Slack itself is the problem, `/health` and the log line remain.

## Operator runbook

- `GET /health` → `{status, cursor, last_success_at, blocked_reason, outputs}`.
- `node src/bridge.mjs status` → state, counts and held outputs.
- Held output: look in the channel for the post (search the relay message ID).
  Found → `node src/bridge.mjs resolve <output_id> confirmed <slack_ts>`.
  Not there → `node src/bridge.mjs resolve <output_id> planned` (it will be sent once).
  Then `node src/bridge.mjs clear-block` and restart.
- Backup: stop the service, copy `bridge.db` (and `-wal`) from the volume. Restore by copying
  back before start. If the store is lost, do not start blind: decide `START` again and accept
  that earlier posts will be repeated, or leave the channel as is.
- Rollback: stop the service. Nothing in the relay depends on it.

## Tests

`RELAY_DIR=<built relay> PG_URL=postgresql://user:pass@host:5432 npm test` runs the local
acceptance suite (56 checks) against a real relay on a scratch database and a fake Slack server: T1 crash
windows, T2 unclear timeouts, T3 exclusivity (local), T4 outage, T5 stop conditions, T6
permissions and unchanged receipts, plus backfill, threading, chunking, redaction, 429 and
earlier-root hydration. T3 on Railway and T7 (phone rendering) run in the deployed test.
