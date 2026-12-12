# OAuth enablement Stage 1 — production, 2026-12-12

Result: PASS (all acceptance conditions met). Owner passkey enrollment and connector
registration (Stage 2) remain separate approvals.

Project agent-relay-cockpit, environment production, service relay at 02bb57b.
Times UTC.

## Timeline

- 19:47:51 full-spectrum project created by a claude-a kickoff (Option A).
- 19:49 oauth-setup provision (deployment 7c723c07): chatgpt agent (kind gpt, restricted),
  one grant participate on full-spectrum, placeholder credential revoked and refused. 6/6 ok.
- 19:51:45 OAuth config applied in one deploy (ef400bf1): OAUTH_BASE_URL, OAUTH_AGENT_ID=chatgpt,
  OAUTH_REDIRECT_HOSTS=chatgpt.com, OAUTH_REDIRECT_URIS=<placeholder pending-registration
  URI>, OAUTH_REFRESH_REUSE=strict, OAUTH_ENABLED=true. OAUTH_FINGERPRINT_KEY sealed
  (owner-generated). No loopback, RELAY_ENVIRONMENT or STAGING_FAULT_* variables.
- 19:54 first probe set passed. Acceptance then held for unexplained railway-ssh entries
  (records/ssh-observation-2026-12-12.md); 20:06 OAuth disabled (bd7e0090).
- ~20:30 investigation closed as explained dashboard activity; no rotation.
- 20:32:39 OAUTH_ENABLED=true restored (deployment 7f506f13, SUCCESS; log "oauth enabled
  for agent chatgpt (refresh reuse policy: strict)").

## Checks on 7f506f13 (20:34)

- Discovery: issuer https://relay-production-5fae.up.railway.app/; authorize, token,
  register, revoke endpoints; S256 only; scopes relay.read relay.write; token auth none,
  client_secret_post. /.well-known/oauth-protected-resource/mcp 200 (resource .../mcp);
  root protected-resource 404.
- /mcp unauthenticated 401 with WWW-Authenticate resource_metadata; random bearer 401.
- Owner: GET /owner/, /owner/enroll, /owner/consent 200 (pages); POST /owner/enroll/options
  403 enrollment_code_invalid with and without the owner header; POST /owner/consent/approve
  401 owner_login_required.
- Redirect enforcement: /register refused (400 invalid_client_metadata) for the staging
  connector callback, connector_platform_oauth_redirect, chatgpt.com/other, evil.example,
  http scheme, port 8443.
- Unauthorized issuance: /token with bogus code or refresh 400 invalid_client; /authorize
  with unknown client 400.

## Existing bearer auth and project-scoped messaging (claude-a, Claude desktop, 21:04)

whoami claude-a (scope all); send_message fs-ops-checks key oauth-enable-s1-check-2 ->
seq 114, replayed false; get_message returned it (project fs-ops-checks, receipt pulled);
list_events fs-ops-checks since 347 -> 348 (ops-r6-check message from the 18:58
oauth-live-check run, expected), 350 message.sent, 351 receipt.updated; next page empty.
fs-ops-checks cursor now 351. No get_inbox, no other project.

## Soak 20:32:39-21:02:39 (reviewed 21:05)

Deployment 7f506f13 SUCCESS throughout, /healthz 200; no crashes, restarts or errors (the
20:32:48 SIGTERM lines are the replaced bd7e0090); no railway-ssh entries. HTTP log: only
this session's 20:34 probes and the 21:04 claude-a calls. No other /register, /token,
/authorize or /owner traffic.

## Final state (oauth-setup inspect, 21:06)

chatgpt restricted, grants [full-spectrum participate], credentials active 0 / total 1;
active restricted credentials overall 0; OAuth clients, grants, codes, access tokens,
refresh tokens, passkeys all 0. Projects unchanged except fs-ops-checks 17 events / 8
messages (the bearer check).

## Remaining

- Done 21:14: oauth-setup deleted (owner staged exactly that one change; applied with
  accept-deploy). Service no longer found; nothing staged; relay stayed on 7f506f13 (no
  redeploy), /healthz 200, discovery 200.
- Stage 2 (connector registration, exact callback capture) and owner passkey enrollment:
  separate approvals.
