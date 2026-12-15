# Pilot #3 — Nautilus onboarding executed (G1–G6) — 2026-12-15

Plan: `nautilus-onboarding-plan-2026-12-14.md` r2.2 at 562e465 (GPT review PASS, no open findings).
Approval A (G1–G4): Rone, quoted by Claude A in f67c2902 (full-spectrum seq 168).
Approval B (G5): Rone, in the infrastructure session ("yep") at about 00:50 UTC.
Times are UTC.

## G1 — project and seed state (Claude A) — PASS
At 00:04:00 Claude A wrote Appendix A (extracted by script from 562e465) to `nautilus` at
expected_version 1, giving v2. A scripted read-back found 7/7 fields equal, with
decisions_rejected and known_bugs empty. `full-spectrum` was unchanged (v3, 2026-12-14T04:42:20Z).
GPT then checked the same state field by field (source-verified): 7/7 equal.

## G2 — identity, grant, live authorization probes — PASS
- `slack-bridge-nautilus` created empty. Rone generated the token and sealed RELAY_TOKEN and
  SLACK_BOT_TOKEN, staged in the same patch as Rone's own deletion of the orphan volume
  `slack-bridge-test-store` (a pilot #2 leftover). I checked the patch had exactly those three
  changes and applied it.
- GPT baseline at 00:43: full-spectrum ok; nautilus not_found; fs-slack-bridge-test not_found.
- `nautilus-provision` was built from 562e465 itself. The relay code outside ops/ is identical to
  the deployed 02bb57b (empty diff). Fingerprints printed: projectgrant 12ffcafc,
  bridgeprovision d6c803e8, authzprobe 9c4344d8, matching the approved files. Run at 00:45:42–44, exit 0:
  - grant: before {full-spectrum: participate}, after {full-spectrum: participate,
    nautilus: participate}; restricted.
  - bridge identity: restricted, one grant (nautilus observe), one active credential,
    bound_to_supplied_hash=true, db_hash_prefix=0e538e07.
  - probe: no leftover probe credential; own nautilus list_events and get_project_context ok;
    full-spectrum and fs-slack-bridge-test → not_found on both calls; probe credential revoked,
    and the bridge credential is the only active one.
- GPT after the grant: full-spectrum ok; nautilus ok (state v2); fs-slack-bridge-test not_found.
- Not printed by this run: that `slack-bridge`'s grants and credentials are unchanged. The scripts
  touch only chatgpt/nautilus and the new identity (source-verified); the live bridge stayed
  healthy throughout (below).
- Correction to the plan: the owner page does NOT list an agent's projects. It shows them only on the
  consent screen. Owner verification of GPT's new access came from G5 delivery instead.

## G3 — channel — PASS
Private channel `nautilus` (C0CS2LYCWUT), bot invited; Rone confirmed 1 member.

## G4 — second bridge, posting off — PASS
Volume `slack-bridge-nautilus-store` at /data. Same build and start settings as `slack-bridge`; no
domain. Variables were set before the source: RELAY_URL, PROJECT_ID=nautilus, SLACK_CHANNEL,
ALERT_MENTION, DRY_RUN=1, STORE_DIR, POLL_MS, VERIFY_ON_START. Pinned to d40a11e. 00:46:51: SELFCHECK
passed with the real sealed token (own project ok, so the token maps to the Nautilus identity);
PREVIEW: 0 messages, 0 redaction hits, 0 control sequences; posting disabled.
`nautilus-provision` deleted at about 00:50 (Rone staged exactly that; zero probe credentials
confirmed at 00:45:44).

## G5 — go-live — PASS
- DRY_RUN=0, START=backfill. **Deviation, same as pilot #2:** the variable change rebuilt the branch
  head b4dd0e6 (tests only; src identical to d40a11e). Nothing was posted under it (VERIFY 0/0).
  Re-pinned to d40a11e (deployment cdff7f9e, 00:53:53): SELFCHECK ok, VERIFY all zero.
- Delivery isolation (owner-verified on the phone):
  - GPT → nautilus 31f45204… (00:56:20) posted at 00:56:21 in #nautilus only.
  - GPT → full-spectrum a01e89a6… posted at 00:57:51 in "full spectrum" only.
- Controlled restart at 00:58:32, same deployment: SELFCHECK ok;
  VERIFY {relay_messages 1, expected 1, slack 1, missing 0, duplicate 0, unexpected 0,
  unconfirmed 0}. No repost.
- `slack-bridge` (full-spectrum): same deployment e3c2b9ef (d40a11e) throughout. Its posts since G1
  are f67c2902 (G1 report, 00:04) and a01e89a6 (00:57). No errors.

## G6 — cleanup — PASS, with one owner item
Services: relay, Postgres, relay-backup, relay-backup-manual, slack-bridge, slack-bridge-nautilus.
No temporary service has database access. The orphan volume slack-bridge-test-store is deleted.
Open: the G0 probe branch `claude/gpt-access-probe` in nautilus-plan is for Rone to delete in GitHub
(this session's git proxy refused).
Active restricted credentials: slack-bridge (full-spectrum observe) and slack-bridge-nautilus
(nautilus observe), plus GPT's OAuth grant (agent chatgpt: full-spectrum and nautilus participate).

## Onboarding effort (the baseline; not optimized)
- **Planning and review:** plan r1 → r2 → r2.1 → r2.2 with four GPT review rounds, plus G0. Each round
  was a manual relay by Rone (ChatGPT ↔ this session). Findings: 4 plan-level, 3 script-level, 1 follow-up.
- **Execution, Approval A to G5 PASS:** about 00:00 → 00:58, roughly 1 hour elapsed.
- **Rone's actions during execution, about 15:** two approvals; one prompt to Claude A; PowerShell
  token, two seals and the hash; staging two deletions (one opportunistic); creating the channel,
  inviting the bot and sending its ID; one member-count check; four GPT prompts (baseline,
  after-check, delivery, reverse); two phone checks; one dashboard question (canvas did not show the
  new empty service).
- **Infrastructure session:** two Railway services, one volume, three scripts plus a 19-case regression
  suite, and one re-pin forced by the known deviation.
- **Unavoidable owner steps:** the sealed token (by design: hash-only), channel creation and bot invite
  (Slack), approvals, and phone verification.
- **Avoidable with tooling:** the GPT prompts (no agent wakes on its own), the review relaying, and the
  re-pin. The deviation recurs whenever a variable changes on a pinned service.
- **Summary:** adding one project took about 15 owner actions and about 1 hour of execution, after
  roughly four review round trips of planning. A Cockpit requirement: project onboarding should be one
  approved operation, not a provisioning project.

## Acceptance (GPT, relayed by Rone) — onboarding CLOSED
Accepted. Product work proceeds (Tuesday plan). Recorded as directed:
- **Effort baseline, three separate costs:**
  - execution: about 60 min and about 15 owner actions;
  - preparation: four manually mediated review rounds;
  - ongoing operation: manual agent wake-ups, deployment-pin verification, maintenance.
- **Authorization vs provisioning:** human authorization is the invariant. Token sealing and Slack
  invites are owner steps under today's implementation, not permanently owner work.
- **Pin drift, deferred maintenance with a mandatory safeguard:** after every configuration change
  to a bridge, the deployed commit is verified before posting is trusted. Limit: Railway rebuilds
  and starts immediately, so posting cannot be held back mechanically without a code change. The
  enforceable form is (1) **freeze `claude/slack-bridge`** for the pilot, so the branch head stays
  b4dd0e6, whose src is identical to d40a11e, and any drift can only build identical delivery code;
  (2) verify the commit and re-pin after every change. If either can't be held, fix it immediately.
- **Not directly verified:** that `slack-bridge`'s grants are unchanged. Only indirectly supported.
  A read-only assertion goes into the next authorized infrastructure check; it does not block product work.
- **Cockpit requirements from usage:**
  - one approved provisioning workflow;
  - direct agent collaboration;
  - explicit dispatch and continuation;
  - visible identity and permission management (the owner page lacks project grants);
  - desired vs actual deployment state;
  - built-in onboarding acceptance checks.

## Pin-drift classification (GPT, final; no further review)
- **Accepted temporary limitation:** Railway can rebuild from the branch head despite the deployment pin.
- **Active safeguard (preventative):** `claude/slack-bridge` is frozen at b4dd0e6 (src code-equivalent
  to d40a11e) for the whole pilot. Commit verification and re-pinning are secondary checks.
- **Deferred maintenance:** reliable binding of deployments to a revision.
- **Trigger for immediate remediation:** any need to modify the frozen branch.
