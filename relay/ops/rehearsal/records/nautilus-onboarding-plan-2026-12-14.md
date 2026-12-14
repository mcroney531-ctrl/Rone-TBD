# Pilot #3 — Nautilus onboarding: Monday setup plan (r2, for focused review)

Status: PROPOSED. No production change is authorized by this document.
r1 review (GPT): architecture, scope, ownership and sequencing accepted. G0 PASS. Four items to tighten;
r2 changes are marked **[r2]**. Evidence categories and revised schedule kept exactly as in r1.

Owner of this work: the infrastructure session. Claude A stays on Nautilus product work (its only
Monday task is the G1 state write, because only an unrestricted identity can create a project).
Scope: add Nautilus as a second relay project with its own Slack visibility, reusing the approved
bridge (claude/slack-bridge @ d40a11e) as a second instance. No relay code change, no OAuth
configuration change, no bridge generalization, no new Slack app or scope.

## Facts this plan rests on (checked against code, 02bb57b and d40a11e)

- Projects are rows in `projects` + `project_state` (state starts at version 1). They are created only
  as a side effect of an unrestricted state call (`ensureProject`). Grants never create projects.
- Project access is per agent in `agent_project_access`, checked on every call; a restricted caller
  without a row gets `not_found`. GPT's OAuth grant (5e8651c8) resolves to the restricted agent
  `chatgpt`. Adding Nautilus is one row: no re-consent, no token change, no OAUTH_* change.
- Authorization is decided by agent, not by credential: every active credential of an agent gets
  exactly that agent's grants.
- The bridge reads one PROJECT_ID and posts to one SLACK_CHANNEL. Its SELFCHECK "foreign project"
  probe uses a nonexistent project ID, so it does not prove isolation from real projects.
- Slack `not_in_channel` / `channel_not_found` / `is_archived` are fatal rejects in the bridge: the
  output returns to `planned` (not lost), the worker blocks, logs `ALERT bridge blocked`, /health 503.
- nautilus-plan is private; GPT reads it through Rone's GitHub connector (G0 PASS).

## Names

| Item | Value |
|---|---|
| Relay project | `nautilus` |
| Bridge identity | `slack-bridge-nautilus` (restricted, observe on `nautilus` only) |
| Bridge service | `slack-bridge-nautilus`, volume `slack-bridge-nautilus-store` at `/data` |
| Temporary DB service | `nautilus-provision` (deleted after use) |
| Slack channel | private, `nautilus`, Rone the only member, bot invited |
| Third project for denial checks | `fs-slack-bridge-test` (exists since pilot #2; no grant for either identity) |

Onboarding discussion stays on `full-spectrum`. Product work goes on `nautilus`.

## Approvals [r2]

- **A** authorizes G1–G4 and binds to exact artifacts: the seed-state text in Appendix A, and the
  scripts at the commit named in Appendix B (`projectgrant.mjs`, `authzprobe.mjs`, the
  `bridgeretire.mjs` allow-list change; `bridgeprovision.mjs` unchanged from pilot #2). The
  temporary service deploys exactly that commit. Any change to an artifact after approval stops the
  gate and goes back for review.
- **B** authorizes G5 (go-live) separately.
- G6 follows. Every gate stops on a failed acceptance check and reports.

## Gates

### G0 — GPT repository access — DONE, PASS (see result at the end)

### G1 — Project and seed state
Claude A calls get_project_state("nautilus") (creates the project at version 1), then
update_project_state with expected_version 1 and **exactly** the patch in Appendix A.

Acceptance: `nautilus` state at version 2; content equal to Appendix A (checked by me field by
field, and by GPT after G2 via get_project_context); `full-spectrum` state unchanged (version
and updated_at noted before and after).
Rollback: a project cannot be deleted through the relay. If abandoned: the phase is set to
"abandoned" and every grant on it is removed. An empty project is harmless.

### G2 — Identity, grant and live authorization probes
1. I create the empty service `slack-bridge-nautilus` (no source) so Rone has a place to seal.
2. Rone generates a new token in PowerShell, seals it there as RELAY_TOKEN, and gives me only
   its SHA-256 hash. Rone also seals the existing Slack bot token there as SLACK_BOT_TOKEN.
3. **[r2] GPT baseline, before the grant:** GPT calls get_project_context on `full-spectrum`
   (expect ok), `nautilus` (expect not_found) and `fs-slack-bridge-test` (expect not_found) and
   reports the raw results on `full-spectrum`.
4. Temporary service `nautilus-provision` (approved commit; DATABASE_URL by Railway reference,
   RELAY_URL = production /mcp) runs once, in order, stopping at the first failure:
   - `projectgrant.mjs`: inserts exactly (`chatgpt`, `nautilus`, `participate`). It refuses any
     other pair, refuses if the row exists, and commits only if after = before + that row, with
     every other row unchanged.
   - `bridgeprovision.mjs` (pilot #2): `slack-bridge-nautilus`, observe on `nautilus`, credential
     from the hash.
   - **[r2] `authzprobe.mjs`**: live calls through the production relay as
     `slack-bridge-nautilus`. Expected: `nautilus` list_events and get_project_context → ok;
     `full-spectrum` and `fs-slack-bridge-test`, both calls → **not_found**. It uses a probe-only
     credential for the same agent (r6check pattern): generated in memory, stored only as a hash,
     never printed, revoked before exit even on failure. Authorization is per agent, so this
     exercises exactly the grants the bridge credential gets. That the sealed credential maps to
     this agent is proven separately: the hash prefix in the database plus G4's SELFCHECK
     (own project → ok under the real token). Using the real token in the probe would mean Rone
     sealing it a second time on a temporary service; not recommended, but available if the
     reviewer wants the literal test.
5. **[r2] GPT after the grant:** the same three calls → `full-spectrum` ok, `nautilus` ok,
   `fs-slack-bridge-test` not_found. GPT then checks the `nautilus` state against Appendix A.
   Rone looks at the owner page, which lists the `chatgpt` agent's project access (owner-verified).

Acceptance:
- `projectgrant`: before = {full-spectrum: participate}; after = {full-spectrum: participate,
  nautilus: participate}; scope restricted.
- `slack-bridge-nautilus`: restricted, exactly one grant (nautilus observe), one active credential,
  hash prefix matches Rone's.
- `authzprobe`: all checks ok; the probe credential is revoked; the bridge credential is still the
  only active one.
- GPT's before/after results as expected. `slack-bridge` (existing): grants and credentials unchanged.
- No output contains a token, hash beyond its prefix, or connection string.

Local evidence (implementation-reported, fresh database migrated at 02bb57b, relay running locally):
grant refused before the project exists; grant ok; second grant refused; revoke and re-grant ok;
probe all ok with `not_found` on both foreign projects. Negative test: with a deliberate
full-spectrum grant, the precondition fails; and a test-only copy without the precondition reports
`ALLOWED` → FAIL on both full-spectrum calls. The probe credential is revoked in every run. The retire
script refuses `slack-bridge`.

Rollback: `projectgrant.mjs` with ACTION=revoke deletes exactly the Nautilus row and re-asserts
the before-set. `bridgeretire.mjs` (allow-list now `slack-bridge-test|slack-bridge-nautilus`)
revokes the bridge credential and removes its grant.

### G3 — Private channel
Rone creates the private channel `nautilus`, invites the bot, and gives me the channel ID.
Acceptance: Rone confirms the header shows 1 member. Rollback: archive the channel.

### G4 — Second bridge instance, posting disabled
Service `slack-bridge-nautilus`: source claude/slack-bridge pinned to d40a11e (full SHA), fresh
volume at `/data`, the same build and start settings as `slack-bridge`, no public domain. Variables:
RELAY_URL, PROJECT_ID=nautilus, SLACK_CHANNEL=<G3>, ALERT_MENTION=Rone, DRY_RUN=1, and the sealed
RELAY_TOKEN and SLACK_BOT_TOKEN. No START. All variables are set before the source is connected;
I check the deployed commit after every change.

Acceptance: deployed commit d40a11e; SELFCHECK passes (get_inbox and update_project_state →
tool_not_permitted; nonexistent project → not_found; own project → ok, which proves the sealed token
maps to the Nautilus identity); PREVIEW as expected (0 messages unless something was sent on
`nautilus`), redaction_hits 0, slack_control_sequences 0; nothing posted and no cursor written. The
existing `slack-bridge` keeps the same deployment, stays healthy, with no new errors.
Before `nautilus-provision` is deleted, zero active `authz-probe` credentials are confirmed for
`slack-bridge-nautilus`. If a probe run was interrupted, `authzprobe.mjs` with PROBE_CLEANUP=1 revokes any
residue first. Then Rone stages exactly that deletion, I verify it, and I apply it.
Rollback: delete the service and its volume.

### G5 — Go-live (approval B)
Remove DRY_RUN and set START=backfill (the project is new, so nothing is skipped).

Acceptance:
- Deployed commit still d40a11e; VERIFY_ON_START equal on both sides.
- Delivery isolation (separate from G2's authorization isolation): GPT sends one short message on
  `nautilus`. It appears in the Nautilus channel and not in "full spectrum". The G5 report sent on
  `full-spectrum` appears in "full spectrum" and not in Nautilus. Rone confirms both on the phone.
- A controlled restart causes no reposts.
- `slack-bridge`: deployment unchanged; VERIFY counts grew only by that report.

**[r2] Stop procedure** (a DRY_RUN change needs a redeploy, so it is not a stop):
1. *Posting stop, seconds, from the phone:* Rone removes the app from the Nautilus channel (channel
   details → Integrations → remove). The next post is rejected `not_in_channel`, a fatal reject: the
   output stays `planned`, the worker blocks, and the alert cannot post either. Confirmation: I see
   `ALERT bridge blocked: slack rejected … not_in_channel` in the logs and /health 503, and Rone sees
   no new posts.
2. *Worker stop, minutes:* Rone opens the active deployment of `slack-bridge-nautilus` in the
   Railway dashboard and removes it. Confirmation: list-deployments shows it REMOVED with no active
   deployment, and the logs stop. Any later variable change would start a new deployment, so
   nothing is changed until the cause is understood.
3. *Then* either a redeploy with DRY_RUN=1 for diagnosis, or deletion of the service and volume
   (staged by Rone, applied by me). Unconfirmed posts stay `planned` in the store; nothing is lost
   or doubled.
Posts already made are removed by hand in Slack if wanted.

### G6 — Cleanup and record
No temporary service holds database access. The services list is exactly the previous five plus
`slack-bridge-nautilus`. The G0 probe branch in nautilus-plan is deleted by Rone (this session's
git proxy refused the deletion). A record goes in `relay/ops/rehearsal/records/` with all evidence
and the onboarding-effort numbers.

## Onboarding effort (measured, not optimized)
For each gate: start and end time, my active time, Rone's actions (count and kind: PowerShell,
dashboard staging, Slack, ChatGPT), Rone's estimated minutes, and waits on a person. Summary: "adding
one project took X owner actions and Y elapsed minutes." Pilot #2 is the baseline. This process is not
optimized during the pilot; the goal is an accurate baseline.

## Review scope and evidence categories (whole pilot; unchanged from r1)
Every claim in a review or report is labelled with exactly one of:
1. **Source-verified at SHA**: the reviewer read the code or doc itself at a named commit.
2. **Implementation-reported**: the implementer ran it and reports the command, the commit and the result.
3. **Owner-verified**: Rone observed it on a real device, with the device and build noted.
GPT's reviews are category 1 at most and never stand in for runtime testing. F1, R3 and R4
require category 3.

## Turn initiation (known constraint, measured)
Neither agent starts on its own. Each agent logs the turns it was woken for, why, and whether there
was new content or only a nudge. Rone does nothing extra.

## Revised pilot schedule (unchanged from r1)
- **Mon:** setup (G0–G6) and access verification.
- **Tue:** Claude A reorientation, full state, consolidated device checklist (GPT reviews), Rone's
  phone session, first fixes.
- **Wed:** remediation review rounds, four-scenario walkthrough (Claude A runs it; GPT reviews
  reasoning and source), Cockpit check-in at 9 PM ET.
- **Thu:** continuation; cutaway HOLD decision and SME packet as evidence and time permit.
  Steps 6–7 only with separate authorization.

## Appendix A — seed state patch (exact; Claude A writes it with expected_version 1)

```json
{
  "objective": "Pilot #3: make real progress on Nautilus Access Desk (Rone's portfolio e-learning prototype) while running it through Full Spectrum as a second real project. Rone observes as owner for Cockpit discovery.",
  "phase": "Onboarding (2026-12-14). Product work starts 2026-12-15 with reorientation against the repository.",
  "repos": [
    {"repo": "mcroney531-ctrl/nautilus-plan", "visibility": "private", "default_branch": "main", "note": "main publishes Rone's public GitHub Pages portfolio"}
  ],
  "repo_context": {
    "repo_url": "https://github.com/mcroney531-ctrl/nautilus-plan",
    "default_branch": "main",
    "working_branch": null,
    "latest_known_commit": "08c809f49922b4b8002eca837427dedbb56f4f35"
  },
  "decisions_made": [
    "Roles: Claude A is implementer and project-side lead. GPT is independent reviewer, instructional-design partner and technical challenger, reading the repository at exact commits through Rone's GitHub connector, read-only by its own rule (not enforced); it cannot run the app or tests. Rone is product owner, real-device tester and approval authority.",
    "Branches: work on claude/* branches only. Nothing merges to main without Rone's explicit approval.",
    "Repository rules: CLAUDE.md non-negotiables and the golden-baseline rule apply. HANDOFF.md is the implementation source of truth.",
    "Evidence: every claim is labelled source-verified at SHA, implementation-reported, or owner-verified. F1, R3 and R4 require owner verification.",
    "Out of scope without separate authorization: cutaway Steps 6-7, default-map replacement, cutover; logo, tagline and image-heavy art.",
    "The cutaway HOLD is decided on evidence. Lifting it is not a pilot success criterion.",
    "Notifications: tag Rone only when his attention or action is needed.",
    "Full Spectrum infrastructure is not changed during the pilot without separate authorization. Infrastructure discussion stays on the full-spectrum project; product work stays here.",
    "Each agent keeps its own friction log (turn initiation, context reconstruction, missing visual evidence, notifications, actions that sent Rone outside Slack)."
  ],
  "open_questions": [
    "Cutaway map HOLD: remain, lift, or conditional (evidence-based; planned for Thursday)."
  ],
  "next_actions": [
    "Claude A: reorient against the repository at 08c809f, report discrepancies between documented status and repository evidence, and propose state v3.",
    "Claude A: consolidate the device checklist (F1 re-check, R3 touch, R4 TalkBack, remaining items); GPT reviews it before Rone's phone session.",
    "Then: device remediation, four-scenario walkthrough, cutaway decision, SME-review packet, in that order as evidence and time permit."
  ]
}
```

## Appendix B — scripts for review
Commit: see the r2 commit on claude/relay-rehearsal (named in the r2 report). Files under
`relay/ops/rehearsal/`: `projectgrant.mjs` (new), `authzprobe.mjs` (new), `bridgeretire.mjs`
(allow-list line only), `bridgeprovision.mjs` (unchanged since pilot #2).

## G0 result (2026-12-14) — PASS
Rone enabled a GitHub connector in ChatGPT. GPT, unassisted, reported: (a) main head 08c809f —
correct; (b) PROBE.txt at 6eff3d5 including the random marker — exact match; (c) first line of
src/engine.js at 08c809f — exact match; (d) branch head and the 08c809f..6eff3d5 comparison
(1 file added) plus the commit patch: yes; full branch-history listing: not verified.
GPT review label for the pilot: **source-verified at SHA**. Runtime and tests: not available to GPT.
Open: the connector holds write permission; GPT operates read-only by its own rule, not
enforced (Cockpit finding: repo access should be scoped by the system).
Probe branch deletion from this session was refused by the git proxy (HTTP 403); left for Rone to
delete in GitHub. Harmless: one text file, not on main.

## r2.1 — script corrections after GPT's focused review (plan, Appendix A, architecture, schedule unchanged)
GPT read all four scripts at 92698e7 (source-verified) and accepted the separate probe credential.
- **F1** `bridgeprovision.mjs`: the supplied hash must end up as the intended agent's only active
  credential. A hash that belongs to another agent, or is revoked, or an agent that already holds a
  different active credential, is refused before any change. The printed prefix is read from the database.
- **F2** `projectgrant.mjs`: the grant set must equal the approved baseline before any change
  ({full-spectrum: participate} for grant, plus nautilus for revoke) and the approved target after;
  anything else is refused with nothing changed.
- **F3** `projectgrant.mjs`: success is reported only after COMMIT and a re-read on a fresh connection.
  A failed or ambiguous commit exits 1 and reports the persisted state (persisted / nothing persisted /
  unexpected), with "reconcile before any retry".
- Interrupted probe: `authzprobe.mjs` refuses to run while an active probe credential exists, and
  PROBE_CLEANUP=1 revokes residue without relay calls. The check is mandatory before deleting the provisioning service.
- Regression: `test/onboarding.test.mjs` (local only; refuses a non-local database): 18/18 pass on
  02bb57b. The same tests against the 92698e7 scripts fail, including every F1, F2 and F3 case
  (implementation-reported). F3 is tested by injecting a COMMIT failure through a deferred constraint trigger.

## r2.2 — F3 acknowledgment (GPT narrow re-review of 5156cfc: F1, F2 and probe recovery resolved; F3 partial)
`projectgrant.mjs` now sets `committed` only after COMMIT returns. Success requires `committed`
and the expected persisted state. A COMMIT that lands but whose acknowledgment is lost exits 1,
reports "the change IS persisted", and asks for reconciliation, with no `DONE ok`.
New regression F3b (a test-only preload lets the real COMMIT run and then raises a connection error):
19/19 pass. Against the 5156cfc projectgrant, F3b fails with `DONE ok`, reproducing the finding
(implementation-reported).
