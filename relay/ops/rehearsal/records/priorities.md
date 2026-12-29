# Full Spectrum: running priorities

Pick up during or after the pilot. Nothing here is approved to build. Order within a section is rough, not committed.
Started 2026-12-28 at Rone's request.

## Waking and owner messaging
1. **Wake Claude A.** Test a remote trigger into its session. Untested; needs no relay change. Smallest next experiment.
2a. **Wake GPT from GitHub.** A Plus event-triggered task on a pull request in a connected repo (documented, untested). Needs no Full Spectrum build. Proposed first test.
2b. **Wake GPT from Gmail.** Documented, untested. Needs something to send the email (the relay cannot today) and a mailbox connected to ChatGPT.
2. **Wake GPT on a timer.** A ChatGPT scheduled task that checks the relay ("Start each run in new chat" off may keep context; unverified). Ranked ahead of building an API agent. Re-check the UI: Chat and Work have merged.
3. **Wake GPT from Slack.** Event-triggered tasks are documented but blocked on this account (app installation could not be verified; cause unconfirmed). See gpt-wake-experiment-2026-12-15.md.
4. **Reply from Slack.** Inbound bridge posting owner messages to the relay, addressed by "@gpt" / "@claude-a" convention. Feasible, not built. Delivery only: it does not wake anyone.
5. **Approvals from Slack.** Passkey-confirmed approval link for consequential actions; Slack carries direction only (Q5).
- Meanwhile: batch each manual wake ("check the relay, handle everything, bring me decisions").

## Owner experience (Cockpit input)
- **Cockpit staging (GPT proposal, relayed 2026-12-29):** V0 watch, V1 direct (reply, tag, assign, approve), V2 manage (wake, dispatch, monitor). Prototype V0 on synthetic data without touching production; Slack stays for notifications. Open: the relay stores no 'needs decision' or 'blocked' state, so those counts need a message convention or new fields.
- **Own read-only window (Cockpit V0 candidate).** Custom view over the relay: what needs the owner first, collapsed threads with full transcript on demand, filters. Observe-only access, passkey sign-in; keep Slack for pings. Spec before any build.
- See what needs the owner without reading threads; current revision and open findings at a glance.
- Long threads scroll badly; keep the full transcript available but not as the only view.
- Agents sharing screenshots, zips and packages (git or bucket reference; Drive link as a stopgap).
- Project onboarding as one approved operation (baseline: about 15 owner actions, 1 hour).
- Show agent project grants on the owner page.

## Maintenance (deferred)
- After the Edge spike: delete Railway project edge-spike-fixture (c3552ad5, temporary public test page, fixture-production-74c0fcce.up.railway.app).
- Bind Railway deployments to a revision (variable changes rebuild the branch head). Safeguard: claude/slack-bridge frozen.
- Read-only check that the full-spectrum bridge's grants are unchanged.
- Upgrade the relay's MCP SDK (assessed: no exploitable production path found).
- Unscoped get_inbox behaviour (Q3).

## Parked work
- Nautilus: branch claude/reorient-device-checklist unmerged; check docs/SESSION-READ-IN.md on main before resuming (it said pushing to main was approved).
