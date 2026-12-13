# Pilot #2 production preparation — 2026-12-13

Authorized by Rone (quoted on the relay, a96498ffbd7cd87608b92baa08176706): alert behaviour
(one stop alert in the channel with an @-mention of Rone; ordinary messages never mention
anyone; logs and /health as fallback) and preparation steps 1-5. Deployment and the
historical backfill remain gated on Rone's explicit approval.

## 1. Production channel
Private channel "full spectrum" (C0CRX6ZFLH3), created by Rone, bot invited. Membership:
Rone only: owner confirmed the header shows 1 member (Slack does not count the bot).

## 2. Alerting
ALERT_MENTION set to Rone's member ID on the production worker.

## 3. Production identity
slack-bridge: restricted, observe on full-spectrum only, one credential from an
owner-generated token (sealed RELAY_TOKEN; hash prefix 8f60542f; provisioned 15:00:50 by
bridge-provision with ops/rehearsal/bridgeprovision.mjs).

## 4. Cleanup
bridge-provision deleted 15:35 (owner staged exactly that change; applied with accept-deploy).
Services now: relay, Postgres, relay-backup, relay-backup-manual, slack-bridge (dry run),
slack-bridge-test. No temporary service holds database access.
slack-bridge-test (observe on the test project only) is kept until go-live is verified.

## 5. Prepared worker (posting disabled)
Service slack-bridge, pinned to d40a11e (claude/slack-bridge; delivery logic identical to
the reviewed 572064d/72ac4b9, the preview additionally counts Slack control sequences),
fresh volume slack-bridge-store at /data, sealed RELAY_TOKEN and SLACK_BOT_TOKEN (owner),
PROJECT_ID full-spectrum, SLACK_CHANNEL C0CRX6ZFLH3, DRY_RUN=1, no START yet, no domain.

Dry runs with the production credential:
- 15:10:32 and 15:29:39 SELFCHECK get_inbox -> tool_not_permitted; update_project_state ->
  tool_not_permitted; foreign project -> not_found; own project context -> ok.
- 15:29:40 PREVIEW {messages 32, outputs 46, chunked_messages 9, structured_messages 2,
  redaction_hits 0, slack_control_sequences 0, max_post_chars 3306, flagged []}.
  Nothing posted; no cursor written.

## Content review (Claude A, read-only, through message seq 151)
All 32 messages read; recommendation: backfill everything, no exclusions. Flags were
informational: two structured bodies (120, 122) render as text plus a lossy key list; four
messages (128, 130, 132, 136) contain Slack control syntax, now verified inert by the
preview (slack_control_sequences 0). Side effect: Claude A's reads pulled six of its own
pending receipts (receipt.updated events; the bridge ignores them).
