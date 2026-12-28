# Pilot #3: pivot from Nautilus to the Edge Android extension spike — 2026-12-28

Decision (Rone): pause Nautilus pilot work and reuse its slot for the Edge Android extension V0 spike.

- **Why:** Nautilus stalled on a phone test that was large relative to the project's priority. Rone
  expects to take part; the finding is about task size and project priority, not owner involvement.
- **Reused unchanged:** relay project `nautilus`, bridge `slack-bridge-nautilus`, the private Slack
  channel C0CS2LYCWUT (Rone may rename it; the ID does not change), existing grants. No Railway,
  relay or OAuth change. `claude/slack-bridge` stays frozen.
- **Accepted cost:** the project ID still reads `nautilus`, and earlier Nautilus messages stay in its history.
- **Needed:** a private GitHub repo for the spike source (Claude A and GPT access); Claude A writes
  the new project state.
- **Nautilus, parked:** branch `claude/reorient-device-checklist` in nautilus-plan, unmerged. Last known:
  `docs/SESSION-READ-IN.md` on main still approved pushing to main (not re-checked); fix before resuming.
