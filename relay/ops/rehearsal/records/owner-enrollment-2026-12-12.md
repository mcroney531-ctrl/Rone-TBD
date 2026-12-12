# Owner passkey enrollment — production, 2026-12-12

Result: PASS. Stage 2 (production GPT connector registration) remains a separate approval.
Relay config unchanged during enrollment (deployment 7f506f13, OAUTH_ENABLED=true, exact
placeholder callback restriction in place). Times UTC.

## Procedure (OPERATIONS.md, OAuth "Enabling" step 3-4)

- Temporary service owner-enroll (02bb57b, root relay, restart NEVER) running
  ops/rehearsal/ownercheck.mjs (50c9b48, sha256 a7436d6cea15d5a0). MODE=install calls the
  relay's own CLI: `owner-code enroll --hash <sha256>`; MODE=inspect is read-only.
- The owner generated each code in the browser on /owner/enroll; only its SHA-256 left the
  device. The plaintext code was never in chat, logs, variables or this session.
- Baseline 21:40: 0 passkeys, 0 codes, 0 owner sessions, 0 OAuth rows, no owner audit events.
- 22:12:14 code 70ee44cf installed (expires 22:27:14). Owner stepped away; it expired unused.
- 22:32:20 code cede4cdf installed (expires 22:47:20).
- 22:34:09 passkey "phone" enrolled (credential Fe_Iq_yJ...); code cede4cdf used_at 22:34:09.

## Verification

- Authenticated owner access: 22:41:23 owner.login with the passkey; /owner/ shows
  "Connections: No connections" and passkey "phone". Inspect: 1 live owner session,
  passkey last_used_at 22:41:23.
- Unauthorized access refused (no session): /owner/api/grants, /owner/api/grants/revoke-all,
  /owner/api/passkeys/:id/revoke and /owner/consent/approve -> 401 owner_login_required,
  also with a forged session cookie; forged /owner/login/verify -> 400 malformed_response;
  guessed enrollment codes -> 403 enrollment_code_invalid.
- Code single use: cede4cdf marked used at redemption; /enroll/options and /enroll/verify
  accept only `used_at is null and expires_at > now()` (owner.ts), so it cannot be redeemed
  again. The browser discards the code after success, so no replay attempt was made with it.
  70ee44cf expired unused. No LIVE codes remain.
- No issuance: OAuth clients, grants, codes, access tokens, refresh tokens, pending requests
  all 0; active restricted credentials 0.
- Audit: owner.code_minted x2 (cli), owner.passkey_enrolled, owner.login.

## Remaining

- Done 22:55: owner-enroll deleted (owner staged exactly that change; applied with
  accept-deploy). Services now: relay, Postgres, relay-backup, relay-backup-manual.
  /healthz 200, discovery 200.
- Stage 2: separate approval.
