# GPT wake experiment: Slack-triggered Work task — 2026-12-15 — BLOCKED on this account (parked)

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
Slack-triggered dispatch is **documented but blocked on this account**. Observed: the ChatGPT app is
listed in the channel, `@ChatGPT hello` got no reply, and Work reports it cannot verify the app
installation. **Plausible, unconfirmed explanation:** the OpenAI-side @ChatGPT agent setup (admin
console, which appears to be a Business/Enterprise feature) is missing. This is an installation failure
on this account, not an established platform limitation. None of the five steps could be tested. No
task was created, no run happened, nothing was sent on the relay (the full-spectrum bridge had no posts
after 00:58). Experiment parked (owner and GPT decision).

## Findings
- Dispatch for GPT remains manual on this account. The bottleneck stands.
- Product finding: ChatGPT stated a task was activated when it wasn't. "Verify the real state, not the
  agent's report" applies to vendor UIs too.
- Discovery backlog: scheduled polling ranks ahead of building a separate API agent (cheaper, and may keep the existing collaboration's context). Candidate (not run): a scheduled task as timed polling ("Start each run in new chat" off →
  runs may continue an existing chat), e.g. hourly in working hours, "check my Full Spectrum queue".
  It needs no Slack app and also tests context continuity.
- Leftover: the ChatGPT app in `#fs-wake-test` (read access to that test channel only). Keep it for a
  later retry, or remove it.

## Note (2026-12-16)
Rone reports ChatGPT's Chat and Work have since merged in his mobile app. The experiment above ran on
the pre-merge UI (separate Work section and Scheduled list). Any retry of the Slack trigger or the
scheduled-polling candidate should re-check where tasks are created and listed, and whether the
"couldn't verify the Slack app installation" error persists.

## Note (2026-12-28)
Owner-verified: a direct message to the ChatGPT app in Slack ("Testing") also got no reply. The app
responds neither to a channel mention nor to a DM. Cause still unconfirmed.

## Follow-up (2026-12-28)
The installed Slack app's Help link (owner-verified) goes to OpenAI's admin guide, "Setting up and
managing @ChatGPT in Slack and Microsoft Teams" (article 20001538). Search results over that guide and
release notes (not read directly): an @ChatGPT agent is created in the OpenAI admin console, and
@ChatGPT is announced for Business and Enterprise. No source found saying a Plus user can create one.
No connect or sign-in option was found in the Slack app. **Likeliest explanation:** this app needs a
Business/Enterprise workspace. Still not proven. An older "ChatGPT app for Slack" article mentions Plus
users; it appears to describe a different, earlier app. Stop here unless OpenAI changes availability.

## GitHub pull request trigger (2026-12-28): WAKE WORKS
Task "PR Relay Wake Test" (saved, Active; owner-verified). Draft PR edge-spike#1 opened 06:45:51 UTC;
the task ran at about 1:46 AM Eastern with no manual prompt (owner-verified run). The run stopped by
design: the event payload omitted the base branch, so the base condition could not be met. No relay
message, connector call or GitHub write (per the run's own report; no message reached full spectrum).
Still untested: unattended relay read and write, and what context the run has.
