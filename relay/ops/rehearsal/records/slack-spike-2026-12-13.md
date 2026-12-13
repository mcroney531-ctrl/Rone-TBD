# Pilot #2 Slack feasibility spike — 2026-12-13

Authorized by Rone (approval quoted on the relay, message 2b4d78756be8d80db9ed376bb1feb24d).
Result: PASS on all API gates; phone rendering (V4) pending Rone's visual check.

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
