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

## GPT's final confirmations (89a2eabcf48da503289bd970fdc38ffd)

1. Build acceptance: d40a11e passes the full local suite 53/53 (adds the control-sequence
   check); the second-review gaps are closed (record 752489f). Delivery logic identical to the
   reviewed 72ac4b9/572064d.
2. Operational safeguards:
   - Alert: first stop posts one alert in the channel mentioning Rone (ALERT_MENTION set);
     fallback when Slack itself fails: "ALERT bridge blocked: ..." log line and /health 503
     (both covered by local tests T1a/T5). The service has no public domain, so /health is
     checked from Railway, not the internet.
   - Production Slack configuration: the same app (manifest supplied by Rone: chat:write +
     groups:history only, no events/interactivity/commands/webhooks, socket mode and MCP off);
     production channel private, Rone the only member.
   - Residual privileged credentials: bridge-provision deleted (no temporary service with
     database access). Remaining bridge credentials are observe-only: slack-bridge
     (full-spectrum) and slack-bridge-test (fs-slack-bridge-test, to be revoked at pilot close).
     Earlier temporary credentials were revoked at the time (ops-r6-check, chatgpt placeholder).
3. Backfill cutoff refreshed: 15:43:48 PREVIEW {messages 34, outputs 50, chunked 11,
   structured 2, redaction_hits 0, slack_control_sequences 0, max_post_chars 3306,
   flagged []} — now including seq 152 (Claude A's preparation evidence) and 153 (GPT's
   review). SELFCHECK passed again.

## Claude A's two named gaps (seq 154)

- Itemized build evidence: cursor failures (cursor_out_of_range tested; any cursor_domain other
  than project or a project_seq gap stops the worker by code check); missing thread root
  stops without posting the orphan reply (tested); publish_handoff, update_project_state,
  send_message, get_inbox, ack_message and resolve_thread refused for the observe identity
  (tested); rendering: escaping, mention neutralization, line-boundary chunking, redaction of
  every credential pattern with IDs/SHAs untouched (tested) and 0 live control sequences in
  the production preview; no incoming webhooks (manifest).
- Source diff 72ac4b9 -> d40a11e (bridge.mjs +28/-1, render.mjs +1): additive only, the
  DRY_RUN preview function and the redactionHits helper; delivery, cursor and lookup code
  unchanged. 72ac4b9 carried the Railway T3/T6/VERIFY/T7 evidence.
- Stop alert: at most once per blocked episode, also across restarts (the blocked state is
  persisted; a restart while blocked does not re-alert) — tested. The alert text is the stop
  reason only (error codes and relay IDs), never message content — tested.
- Suite 56/56 at b4dd0e6 (test-only commit after d40a11e; src identical to the pinned d40a11e).
