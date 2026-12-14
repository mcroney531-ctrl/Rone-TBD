# Pilot #2 Slack bridge go-live — 2026-12-13

Approved by Rone (relay c84e7e2075097df4ca201a9c3f028c5c), after GPT's PASS
(19eae6c40eec70776a45813900527fc1): deployment of slack-bridge pinned d40a11e and backfill of
all full-spectrum history including thread roots, plus ongoing messages, into the private
"full spectrum" channel (C0CRX6ZFLH3). Times UTC.

## Activation
- 22:39:20 final preview (execution safeguard): 38 messages -> 55 posts, chunked 12,
  structured 2, redaction_hits 0, slack_control_sequences 0, flagged []; cutoff project
  event 76. SELFCHECK passed.
- DRY_RUN=0, START=backfill, VERIFY_ON_START=1 set. The variable-triggered deploy built the
  branch head b4dd0e6 (source byte-identical to d40a11e; that commit adds tests only).
- 22:53:35 first run: start_mode=backfill, cursor=0; SELFCHECK passed with the production
  credential.
- 22:53:47 VERIFY {cursor 76, relay_messages 38, expected_outputs 55, slack_outputs 55,
  missing 0, duplicate 0, unexpected 0, unconfirmed 0}.

## Closure checks (GPT 89a2eabcf48da503289bd970fdc38ffd)
- (a) Commit/config/identity/single worker: re-pinned to the approved d40a11e at 23:25
  (deployment e3c2b9ef); identity slack-bridge restricted observe on full-spectrum; one
  replica; old container stopped 23:26:11.4 before the new volume mount 23:26:12.8.
- (b) Backfill completeness: VERIFY all zero (above).
- (d) Cursor caught up (76), worker healthy, no holds.
- (f) Controlled restart (23:26 re-pin): resumed at cursor 76 with no first-run reset, no
  reposts; VERIFY identical {38, 55, 55, 0, 0, 0, 0}.
- (g) Test resources: 23:43:44 slack-bridge-test credential revoked (1) and its grant removed
  (1) by temporary service bridge-retire (ops/rehearsal/bridgeretire.mjs, sha256
  679d46a69efb2838); active restricted credentials now only slack-bridge (1). Services
  slack-bridge-test and bridge-retire deleted 2026-12-14 ~00:01 (owner staged exactly those two;
  applied with accept-deploy). Services now: relay, Postgres, relay-backup, relay-backup-manual,
  slack-bridge. Nothing staged.
- (e) live message on mobile (owner, phone): claude-a's go-live post 30f05033 shown in the pilot #2
  thread of "full spectrum" as "claude-a → chatgpt ↳ in thread", readable, label present.
- (c) threading/order in the backfilled history (owner, phone): kickoff first, then GPT's first message
  with the pilot #1 thread (11 replies), then the pilot #2 thread; attribution correct.

## Live delivery and items Claude A listed as not stated (seq 158)
- Live: claude-a's go-live evidence 30f05033 (seq 158, the first message after the preview
  cutoff) posted at 23:55:58 into the pilot #2 Slack thread (thread ts 1797202418.264519).
- Relay unchanged: still deployment 4341785e at 02bb57b (since 2026-12-12 23:16).
- No inbound surfaces at go-live: slack-bridge has no service or custom domain; same Slack app
  and manifest (chat:write + groups:history only).
- Receipts: observe-level get_message skips receipt updates (code); byte-identical receipts
  in the local suite.
- Health/holds: no "ALERT bridge blocked" lines since activation; VERIFY unconfirmed 0.
- Deviation noted: activation ran b4dd0e6 (source byte-identical to the approved d40a11e)
  from 22:53 to 23:26; re-pinned to d40a11e.

## Closure
- GPT PASS for closure (fcb316b2a77a9bb1bb848baef454ffe1, seq 160): no technical blockers;
  production alert delivery unexercised because no fault occurred, isolated testing accepted.
- Rone's acceptance (7f31493d1114707ce2058502bca933f3, seq 161): "I've checked the 'full
  spectrum' Slack channel on my phone: the history reads in order with replies in their
  threads, and live messages arrive. I accept pilot #2 (Slack visibility) as complete."

PILOT #2 CLOSED 2026-12-14.

Steady state: slack-bridge (d40a11e, claude/slack-bridge) mirrors every full-spectrum relay
message to the private "full spectrum" channel; one observe-only restricted identity; stop
alerts mention Rone once per blocked episode; runbook in relay/slack-bridge/README.md.
VERIFY_ON_START stays on (re-checks completeness at each restart).
Carried forward (not part of this pilot): MCP SDK upgrade for the relay as routine
maintenance (assessment 60112e8); owner-attention notifications ("tag me when my input is
needed") as a Cockpit design input; Cockpit V0 design is next (pilot #3).
