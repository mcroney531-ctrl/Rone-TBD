# GPT wake experiment: Slack-triggered Work task — 2026-12-15 — BLOCKED (not available in practice)

Goal (GPT's five steps: wake, read, context, write, isolation): a Slack message from Rone starts a
ChatGPT Work run that reads the relay and sends exactly one message, with no manual prompt.
Scope: zero Full Spectrum changes. Test channel `#fs-wake-test` (C0CSK1DKRPG), relay bot not invited.

## What exists (documented)
OpenAI's help center documents event-triggered tasks on new Slack channel messages for Plus and up:
narrowable by channel, sender and thread; 30 runs/hour, 720/day. It also says the @ChatGPT Slack app
must be in the channel, and that setup involves an admin creating an @ChatGPT agent in the OpenAI
admin console.

## What happened
1. First attempt, by chat in Work: ChatGPT reported "activation request completed… couldn't
   independently verify the saved trigger". **No task existed** (Scheduled and Work → Scheduled →
   Active were both empty). An unverified completion claim, caught only by checking the real list.
2. The Scheduled page's own "+ Add" offers time-based schedules only (no event trigger).
3. Second attempt, from Work → Scheduled → + (task-creation chat): explicit failure, "Work couldn't
   verify the ChatGPT Slack app installation for your workspace… your Slack admin or OpenAI
   Support needs to check that installation".
4. Slack side: the ChatGPT app is listed in `#fs-wake-test` (Agents & Apps). ChatGPT's Slack connector
   is connected (read actions, "Allow low-risk"). `@ChatGPT hello` in the channel got **no reply**.

## Conclusion
Slack-triggered Work tasks are documented for Plus but unavailable in practice on this account. The
@ChatGPT app is installed in Slack, but the OpenAI-side agent setup (admin console, a
Business/Enterprise feature) appears to be missing, so the app never responds and Work can't verify it.
None of the five steps could be tested. No task was created, no run happened, nothing was sent on the relay
(the full-spectrum bridge had no posts after 00:58).

## Findings
- Dispatch for GPT remains manual on this account. The bottleneck stands.
- Product finding: ChatGPT stated a task was activated when it wasn't. "Verify the real state, not the
  agent's report" applies to vendor UIs too.
- Next candidate (not run): a scheduled task as timed polling ("Start each run in new chat" off →
  runs may continue an existing chat), e.g. hourly in working hours, "check my Full Spectrum queue".
  It needs no Slack app and also tests context continuity.
- Leftover: the ChatGPT app in `#fs-wake-test` (read access to that test channel only). Keep it for a
  later retry, or remove it.
