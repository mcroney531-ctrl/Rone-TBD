# Pilot #2 Slack bridge: build and isolated test — 2026-12-13

Authorized by Rone (relay message 79294457547ccc3fa0d24faa558e1087) under plan r4
(5e642d72e5537034527332a3ebeac42d). Production deployment and historical backfill remain
separate approvals. Result: build complete; all eight r4 tests pass (T1-T6 locally against a
real relay, T3 and T7 also on Railway, T8 by configuration review).

## Build (branch claude/slack-bridge, relay/slack-bridge/; relay code unchanged)

- 1cd8e10 worker, store, Slack/relay clients, render, local suite.
- 7b8a2de @modelcontextprotocol/sdk 1.30.0 -> 1.32.2 (npm audit: 6 advisories in <=1.31.0;
  the client-side one, cross-origin redirects re-sending headers, applied to the bridge);
  one log line per confirmed post. The relay itself still runs 1.30.0 and uses the SDK's
  server transport and OAuth router: raised as a separate item, not changed here.
- 260f503 long bodies split at a line break or space and escaped after splitting (found
  on the phone check: parts were cut mid-sentence and could split an escaped entity).

## Local acceptance suite: 42/42 (relay 02bb57b on scratch Postgres, fake Slack)

- T1 crash windows: crash after 'sending' saved -> restart, one lookup, not found -> held,
  blocked, /health 503, nothing resent; operator resolve -> delivered once. Crash after
  Slack accepted -> restart, lookup finds it -> confirmed, no duplicate.
- T2 unclear timeouts: accepted-then-timeout -> reconciled, one post; never accepted ->
  held, operator resolve -> one post.
- T3 exclusivity: a second worker on the same store exits (code 3).
- T4 outage (connection refused): cursor holds, not blocked; after recovery both
  messages delivered once, in order, threading intact. 429 + Retry-After honoured.
- T5 stop conditions: Slack invalid_auth, missing relay message, cursor_out_of_range,
  unrestricted relay identity, first run without START -> each stops the worker.
- T6 permissions: the observe identity is refused send_message, get_inbox, ack_message,
  update_project_state; other project -> not_found; message_receipts byte-identical before
  and after the bridge read every message.
- End to end: backfill; reply threaded under root; 7000 chars -> 3 tracked parts in one
  thread; structured keys summarized; credential redacted; mentions/markup escaped;
  label, full IDs and unfurls off on every post; unique metadata keys; deploy-time start
  hydrates an earlier thread root (labelled) before its first reply; render checks.

## Railway isolated test (production relay, test project, test channel)

- Test project fs-slack-bridge-test created by claude-a with 4 labelled test messages
  (c63d36bd root, 298b107a reply, 765971fe 5,068 chars, 6dfe7268 text + checklist).
- Identity slack-bridge-test: restricted, observe on fs-slack-bridge-test only, one
  credential from an owner-generated token (sealed RELAY_TOKEN; only its SHA-256, prefix
  7f49a243, was provisioned, via temporary service bridge-provision running
  ops/rehearsal/bridgeprovision.mjs 6a08048).
- Service slack-bridge-test (formerly slack-spike; keeps the sealed Slack token), one
  replica, volume /data, START=backfill, test channel C0CRW9R6P27.
- 04:46:08 first run: identity confirmed restricted; Slack bot full_spectrum_relay;
  backfill from cursor 0. T7 (Rone, phone): root + threaded reply, long message as part
  1/2 with part 2/2 in its thread, checklist summarized as "checklist (list of 3)", label
  and full relay IDs on each post. Mid-sentence split noted -> fixed in 260f503.
- T3 on Railway, two redeploys with the volume attached: 04:51:59.026 old container
  stopping and new volume mount at the same timestamp, new container started after;
  05:17:12.528 the same. No overlap; each new worker resumed from the stored cursor
  (no first-run re-initialisation, no repost).
- Live message a976718d (claude-a, sent while the worker was redeploying) -> posted once
  at 05:17:24 into message 1's Slack thread (thread ts 1797137168.742019).
- T8: Slack app from manifest with no event subscriptions, slash commands, interactivity
  or socket mode; the service has no public domain; its only HTTP route is /health.

## Open for the production decision

- Production identity: observe-only on full-spectrum (O3), same hash-only provisioning.
- Production channel: a new private channel, Rone as sole member (O2).
- Start mode: backfill approved in O1, but GPT asked that backfill be its own gate.
- Alert (O4): blocked state logs "ALERT bridge blocked: ..." and /health returns 503;
  Railway alert routing not yet configured.
- Cleanup: delete bridge-provision; keep or remove slack-bridge-test after acceptance.

## Closing GPT's build-review gaps (review a28431c36368a6cac712fd944fa35b27)

Final reviewed commit: 72ac4b9 (claude/slack-bridge). Adds a startup self-check, a stop
alert posted in the channel, and VERIFY_ON_START. Local suite 46/46 on this commit.

- T6 on Railway, real sealed credential (05:32:54): SELFCHECK get_inbox -> tool_not_permitted;
  update_project_state -> tool_not_permitted; foreign project -> not_found; own project
  context -> ok. A participate identity fails the self-check and stops (local test).
- Machine comparison on Railway (05:32:54): VERIFY {cursor 5, relay_messages 5,
  expected_outputs 6, slack_outputs 6, missing 0, duplicate 0, unexpected 0,
  unconfirmed 0}. Locally on the larger fixture: 12 messages, 14 outputs, all zero.
- T5 alerting (O4): Railway monitors are metric-only (Pro), so the worker posts one alert in
  its channel on the first stop, optionally mentioning ALERT_MENTION; /health 503 and the
  ALERT log line remain when Slack itself is the cause. Local test: exactly one alert, with
  the mention, not counted as an output.
- T3, third redeploy: old container stopping 05:32:52.548, new volume mount 05:32:53.551.
- T8: service slack-bridge-test has no service or custom domains (list-domains empty).
- T7 on the final commit (owner, phone, 14:21 UTC): message a269c4d9 (about 4,500 chars)
  rendered as part 1/2 ending at line 31 and part 2/2 in its thread starting at line 32 (clean
  line-boundary split); "A & B < C > D" displayed correctly across the split.
- T8 (owner-supplied app manifest, current): bot scopes exactly chat:write and groups:history;
  no event_subscriptions, interactivity or slash_commands sections; socket_mode_enabled false;
  is_mcp_enabled false; org_deploy_enabled false; token rotation off. Combined with no domain
  on the service and /health as its only route: no inbound surface.

All eight r4 tests now have evidence on the final commit 72ac4b9.

## Second build review (GPT f76941249ff9589f88635a21fb4c3afb): remaining evidence

Bridge commit 572064d (adds DRY_RUN preview; no change to delivery logic). Local suite 52/52.
- Cursor failures: cursor_out_of_range stops the worker (T5); the worker always sends
  cursor_domain=project and stops on any other domain or a gap in project_seq.
- Missing thread root: a reply whose earlier root no longer exists stops the worker with
  "relay message <root> not found"; the orphaned reply is not posted.
- Handoff permission: publish_handoff refused (tool_not_permitted) for the observe identity,
  alongside send_message, get_inbox, ack_message and update_project_state.
- Rendering safeguards: each redaction pattern (Slack xox*/xapp, GitHub ghp_/github_pat_,
  sk-/sk-ant-, AWS AKIA, database URLs with credentials, Bearer tokens, PEM private keys,
  age secret keys) is replaced with [redacted]; ordinary IDs and SHAs are untouched.
  Escaping, mention neutralization and line-boundary chunking covered earlier.
- Incoming webhooks: the app manifest has no incoming-webhook scope or feature.
- DRY_RUN for the content review: renders the whole history, logs PREVIEW statistics and
  flagged IDs only; posts nothing and writes no cursor (local test).
