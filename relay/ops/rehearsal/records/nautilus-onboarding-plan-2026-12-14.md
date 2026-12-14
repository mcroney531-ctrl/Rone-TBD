# Pilot #3 — Nautilus onboarding: Monday setup plan (r1, for review)

Status: PROPOSED. No production change is authorized by this document.
Owner of this work: the infrastructure session (this one). Claude A stays on Nautilus product work.
Scope: add Nautilus as a second relay project with its own Slack visibility, reusing the approved
bridge (claude/slack-bridge @ d40a11e) as a second instance. No generalization of the bridge, no
relay code change, no OAuth configuration change, no new Slack app or scope.

## Facts this plan rests on (checked against code, 02bb57b and d40a11e)

- Projects are rows in `projects` + `project_state`. They are created only as a side effect of an
  unrestricted write (`ensureProject` in update_project_state / get_project_state). Grants never
  create projects (`provisionAgent` refuses `no_such_project`).
- Project access is per agent in `agent_project_access`, checked on every call. GPT's OAuth grant
  (5e8651c8) resolves to the restricted agent `chatgpt`; adding Nautilus is one access row for that
  agent. No re-consent, no token change, no OAUTH_* variable change. The owner page already lists
  the agent's project access, so Rone can see the result himself.
- The bridge reads exactly one PROJECT_ID and posts to exactly one SLACK_CHANNEL. A second project
  needs a second service, store and identity.
- The bridge's SELFCHECK "foreign project" probe uses a nonexistent project ID, not a real one.
  Cross-project isolation of the new identity is therefore proven by the database grant assertion
  plus the live delivery test (G5), not by SELFCHECK alone.
- The existing Slack app (chat:write, groups:history) can post to any private channel its bot is
  invited to. No app or scope change.
- nautilus-plan is a **private** repository. GPT can only read it through a GitHub connector in
  ChatGPT that Rone authorizes; there is no public fallback (Pages serves `main` only).

## Names

| Item | Value |
|---|---|
| Relay project | `nautilus` |
| Bridge identity | `slack-bridge-nautilus` (restricted, observe on `nautilus` only) |
| Bridge service | `slack-bridge-nautilus`, volume `slack-bridge-nautilus-store` at `/data` |
| Temporary DB service | `nautilus-provision` (deleted after use) |
| Slack channel | private, name `nautilus`, Rone the only member, bot invited |

Operational discussion about onboarding stays on `full-spectrum`. Product work goes on `nautilus`.

## Gates

Proposed approvals: **A** covers G0–G4 (nothing is posted to Slack). **B** covers G5 (go-live).
G6 follows automatically. Each gate stops on any failed acceptance check and reports.

### G0 — GPT repository access (no production change; can run first)
1. Rone enables a GitHub connector in ChatGPT with access to nautilus-plan (Rone's decision; read
   access is enough).
2. I push a probe branch `claude/gpt-access-probe` to nautilus-plan containing one file with a
   random marker, and give Rone its full commit SHA. Nothing else changes; `main` is untouched.
3. GPT is asked to report, without help: (a) the current `main` head SHA; (b) the marker, read
   from the file at that exact probe SHA; (c) the first line of `src/engine.js` at
   `08c809f49922b4b8002eca837427dedbb56f4f35`; (d) whether it can list commits or diffs between two SHAs.

Acceptance: (a)–(c) exactly correct. (d) recorded as-is.
Outcome sets GPT's review scope: **source-verified at SHA** if (a)–(c) pass; otherwise GPT reviews
only what is quoted to it, and every GPT review is labelled that way.
Rollback: delete the probe branch; Rone can remove the connector.

### G1 — Project and seed state
Claude A creates `nautilus` by writing seed state v1 with update_project_state. Content (drafted by
me, approved by Rone): repo and default branch, owner, branch/merge rule (claude/* only, nothing to
`main` without Rone), the three evidence categories, the workstream list, and pointers to
CLAUDE.md / HANDOFF.md. No assessments of the product; those come from Tuesday's reorientation.

Acceptance: project_state for `nautilus` at version 1, content as approved; `full-spectrum` state
unchanged (version and updated_at).
Rollback: projects cannot be deleted through the relay. If abandoned, the state is marked abandoned
and every grant on it is removed. An empty project is harmless.

### G2 — Identity and grant provisioning (temporary DB access)
1. I create the empty service `slack-bridge-nautilus` (no source yet) so Rone has a place to seal.
2. Rone generates a new token in PowerShell, seals it as RELAY_TOKEN on that service, and gives me
   only its SHA-256 hash. Rone also seals the existing Slack bot token there as SLACK_BOT_TOKEN.
3. Temporary service `nautilus-provision` runs two self-verifying scripts once:
   - `projectgrant.mjs` (new, ~30 lines, reviewed before use): inserts exactly one row
     (`chatgpt`, `nautilus`, `participate`); refuses if a row already exists; prints the
     agent's grants before and after.
   - `bridgeprovision.mjs` (already used in pilot #2, unchanged): `slack-bridge-nautilus`,
     observe on `nautilus`, credential from the hash.

Acceptance:
- `chatgpt`: before = {full-spectrum: participate}; after = {full-spectrum: participate,
  nautilus: participate}. Scope still restricted. Owner page shows both.
- `slack-bridge-nautilus`: restricted, exactly one grant (nautilus, observe), one active
  credential, hash prefix matches what Rone gave.
- `slack-bridge` (existing): grants and credentials unchanged.
- Nothing printed contains a token or a connection string.

Rollback: `projectgrant.mjs ACTION=revoke` deletes exactly the Nautilus row and re-asserts the
before-set. The bridge credential is revoked with the retire script (allow-list extended to this one
identity; it still refuses everything else).

### G3 — Private channel
Rone creates the private channel `nautilus`, invites the bot (`/invite @full_spectrum_relay`), and
gives me the channel ID. Acceptance: Rone confirms the header shows 1 member (Slack doesn't count the bot).
Rollback: archive the channel.

### G4 — Second bridge instance, posting disabled
Service `slack-bridge-nautilus`: source claude/slack-bridge pinned to d40a11e (full SHA), fresh
volume at `/data`, same build/start settings as `slack-bridge`, no public domain. Variables:
RELAY_URL (same as production), PROJECT_ID=nautilus, SLACK_CHANNEL=<G3 ID>,
ALERT_MENTION=Rone's member ID, DRY_RUN=1, sealed RELAY_TOKEN and SLACK_BOT_TOKEN. No START yet.
All variables are set before the source is connected. After **every** change I check the deployed
commit (pilot #2 deviation: a variable change rebuilt the branch head).

Acceptance: deployed commit d40a11e; SELFCHECK passes (get_inbox and update_project_state →
tool_not_permitted, nonexistent project → not_found, own project → ok); PREVIEW shows the
expected message count (0 unless something was already sent on `nautilus`), redaction_hits 0,
slack_control_sequences 0; nothing posted, no cursor written. Existing `slack-bridge`: same deployment,
healthy, no new errors.
Then `nautilus-provision` is deleted: Rone stages exactly that deletion, I verify it, then apply.
Rollback: delete the service and its volume.

### G5 — Go-live (separate approval B)
Remove DRY_RUN, set START=backfill (the project is new, so backfill and now are the same set,
and nothing is skipped).

Acceptance:
- Deployed commit still d40a11e; VERIFY_ON_START equal on both sides.
- **Delivery and isolation test:** GPT sends one short message on `nautilus` (also proves its new
  grant) → it appears in the Nautilus channel and **not** in "full spectrum". The G5 report on
  `full-spectrum` → appears in "full spectrum" and **not** in Nautilus. Rone confirms both on the phone.
- A controlled restart of the new worker causes no reposts.
- `slack-bridge`: deployment unchanged, VERIFY counts grew only by that one report message.

Rollback: set DRY_RUN=1 (stops posting at once), or delete the service. Posts already made are
removed by hand in Slack if wanted.

### G6 — Cleanup and record
No temporary service holds database access; the probe branch is deleted; the services list is
exactly the previous five plus `slack-bridge-nautilus`. A record goes in
`relay/ops/rehearsal/records/` with the evidence above and the onboarding-effort numbers below.

## Onboarding effort (measured, not solved)
For each gate: start/end time, my active time, Rone's actions (count and kind: PowerShell, dashboard
staging, Slack, ChatGPT), Rone's estimated minutes, and waits on a person. Summary line:
"adding one project took X owner actions and Y elapsed minutes." Pilot #2 is the comparison
baseline (same steps, first time). This feeds the Cockpit requirement: what project onboarding
should cost.

## Review scope and evidence categories (whole pilot)
Every claim in a review or report is labelled with exactly one of:
1. **Source-verified at SHA**: the reviewer read the code or doc itself at a named commit.
2. **Implementation-reported**: the implementer ran it (tests, Playwright, screenshots) and reports
   the command, the commit and the result. The reviewer did not run it.
3. **Owner-verified**: Rone observed it on a real device, with the device and build noted.
GPT cannot run the app or the tests. Its reviews are category 1 at most (if G0 passes) and never
stand in for runtime testing. Nothing gets "passed" on category 2 alone where category 3 is the
requirement (F1, R3, R4).

## Turn initiation (known constraint, measured)
Neither agent starts on its own. Every GPT turn and every Claude A turn begins with a prompt from
Rone. Each agent logs the turns it was woken for, why, and whether there was new content or only a
nudge. Rone does nothing extra; the count comes from the relay and the agents' friction logs.

## Revised pilot schedule
- **Mon:** this setup (G0–G6) and access verification. Infrastructure session only.
- **Tue:** Claude A reorientation against the repo, the full seed state, the consolidated device
  checklist (GPT reviews it), Rone's phone session, and the first fixes.
- **Wed:** remediation review rounds, the four-scenario walkthrough (Claude A runs it; GPT reviews
  the reasoning and the source), and the Cockpit check-in at 9 PM ET.
- **Thu:** continuation; the cutaway HOLD decision and the SME packet as evidence and time permit.
  Steps 6–7 only with separate authorization.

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
