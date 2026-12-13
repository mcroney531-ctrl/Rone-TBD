# Pilot #2 Slack feasibility spike — 2026-12-13

Authorized by Rone (approval quoted on the relay, message 2b4d78756be8d80db9ed376bb1feb24d).
Result: PASS on all API gates including paginated reads; phone rendering (V4) PASS by Rone.

## Setup

- Slack app "Full Spectrum Relay (spike)" in workspace Team RONE, created by Rone from a
  manifest: bot user only, scopes chat:write and groups:history, no event subscriptions,
  slash commands, interactivity or socket mode. Private test channel C0CRW9R6P27
  (#fs-relay-spike), bot invited.
- Temporary Railway service slack-spike (node:22-alpine, restart NEVER) running
  ops/rehearsal/slackspike.mjs (5335966, sha256 46d0dbfd387513d2). SLACK_BOT_TOKEN set and
  sealed by Rone; listed as sealed before the run; never printed. No relay identity or
  relay access was used or created.

## Results (run spike-mxl8zcx7, 02:51:43-02:51:45 UTC)

- G0 auth: ok, bot user full_spectrum_relay; granted scopes exactly [chat:write, groups:history].
- G1 root post with message metadata (relay_message_id, relay_thread_id) and unfurls off:
  ok; metadata echoed in the post response.
- G2 threaded reply, then bot-only conversations.replies with include_all_metadata: reply
  visible after 272 ms; its metadata readable.
- G3 bot-only conversations.history with include_all_metadata: root found by relay message
  id on page 1; ts matches.
- G4 latency: history 115 ms, replies 272 ms.
- G5 8 sequential threaded posts: 8 ok, 0 rate-limited, 0 errors.

## Not tested here

- Phone rendering (V4/T12): Rone to check the escaped line (literal <@U000>, <!here>,
  <!channel>, &amp; and link markup, no ping, no preview), the italic non-authoritative
  label, the IDs footer, and the thread of 1 reply + 8 rate posts.
- Railway worker exclusivity (T3): a build-stage test, not part of this spike.

## Extension: paginated reads and read rate limits (GPT's remaining gate)

Run spike2-mxl9j6pf, 03:07:07-03:07:16 UTC, same service and channel; script
ops/rehearsal/slackspike2.mjs (1965e0b, sha256 6bc5d7240e6d146f).

- P1 setup: 2 top-level markers + 11 threaded fillers posted, 0 errors (root now has 20 replies).
- P2 conversations.replies limit=100: returned 21 of 21 (parent + 20), has_more false. No
  per-request cap below the requested limit (in particular, not capped at 15).
- P3 conversations.replies paged at limit=3: the first run's known reply
  (spike-mxl8zcx7-rate-0) found by relay id on page 7 of 7, via next_cursor.
- P4 conversations.history paged at limit=1: the known root found by relay id and ts on
  page 3, beyond the two newer markers.
- P5 6 back-to-back history reads + 6 back-to-back replies reads: 12 ok, 0 rate-limited.

Read pagination works for both history and thread replies with bot-only access, and this
internal app shows no sign of the 1-request-per-minute / 15-object read restriction Slack
applies to some non-Marketplace apps.
