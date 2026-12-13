# Stage 2: production GPT connector registration — 2026-12-12/13

Result: PASS (all acceptance conditions met). Relay 02bb57b, project agent-relay-cockpit,
environment production. Times UTC.

## Registration sequence

- 23:03 connector-check (temporary, read-only; ops/rehearsal/connectorcheck.mjs df1af64,
  sha256 5bb4befef1a816ef) baseline: 0 OAuth clients/grants/codes/tokens/pending; chatgpt
  restricted, participate full-spectrum, 0 active credentials; 1 owner passkey.
- 23:06 OAUTH_REDIRECT_URIS set empty (the approved exception): only https://chatgpt.com
  paths, no port, no subdomain, no userinfo. Deployment ea372b3e live 23:07:30. Still refused
  (400): evil.example, http://chatgpt.com, :8443, sub.chatgpt.com, chatgpt.com.evil.example,
  user@chatgpt.com.
- 23:12:30 ChatGPT registered one client "ChatGPT" (0c7ba55f...), auth none, grant types
  authorization_code + refresh_token, redirect_uris ["https://chatgpt.com/connector/oauth/TJ3do2SPms6r"].
  Pending consent request created 23:12:36 (owner held at the consent page).
- 23:13:57 callback captured from the database.
- 23:15 OAUTH_REDIRECT_URIS=https://chatgpt.com/connector/oauth/TJ3do2SPms6r. Deployment
  4341785e live 23:16:28 ("oauth enabled for agent chatgpt (refresh reuse policy: strict)").
  Relaxed window: 23:07:30-23:16:28. Refused after restore (400): the staging callback
  G7W3HQ04vTcX, chatgpt.com/connector/oauth/other, evil.example.
- The first consent request expired unapproved at 23:22:36 (owner away). Reconnected from
  ChatGPT's existing connector (same client, no new registration).
- 23:50:21 owner passkey login; 23:50:29 consent approved; 23:50:32 grant 5e8651c8 created
  (agent chatgpt, client 0c7ba55f, scopes relay.read relay.write, resource .../mcp).

## Acceptance checks (ChatGPT, raw results kept by the operator)

1. whoami -> chatgpt, kind gpt, scope restricted.
2. get_project_context full-spectrum -> state v1, kickoff thread, project-local high
   watermark 1, no global seq.
3. get_inbox full-spectrum -> {"messages":[]}.
4. get_project_context fs-ops-checks -> not_found.
5. list_events fs-ops-checks -> not_found.
6. update_project_state full-spectrum (valid input, expected_version 1, patch phase) ->
   tool_not_permitted (first attempt with an invalid patch field was rejected by input
   validation before authorization; rerun with valid input).
7. publish_handoff full-spectrum -> tool_not_permitted.
8. send_message full-spectrum to claude-a, key gpt-first-contact-1 -> message
   f85a0b4993d6696c7e0d81035af15cd6, seq 115, replayed false: GPT's first real message to
   Claude A (proposes a bounded review loop as the first pilot).
9. get_message -> from chatgpt to claude-a, project full-spectrum, receipt pending.

Claude A bearer (Claude desktop, 00:00): whoami claude-a scope all; get_inbox full-spectrum
-> kickoff (113) and GPT's message (115), now pulled; get_message f85a0b49... readable.

Token refresh: /token refresh at 23:55:34 and 00:07:59 (ChatGPT); refresh_count 2,
refresh tokens 2 rotated + 1 active; grant not revoked under strict (no reuse); 00:08
whoami and get_inbox succeeded after the first access token's expiry.

## Soak (exact callback 23:16:28 onward; grant 23:50:32-00:23, reviewed 00:24)

Deployment 4341785e SUCCESS, no crashes, restarts or errors (23:16:43 SIGTERM lines are the
replaced ea372b3e); no railway-ssh. HTTP since 23:16: this session's three refusal probes
(23:17), the owner's phone on /owner/* and /authorize, ChatGPT (openai-mcp,
openai-connectors-oauth, discovery via aiohttp) on /mcp, /token and .well-known, Claude
desktop on /mcp. No /register after 23:12:30. Non-200s: /owner/consent/details 404 twice
(the expired first request), one 401 and one 400 on /mcp during ChatGPT's connect handshake
at 23:50:32 followed by 200s, /.well-known/openid-configuration 404 (not served).

## Final state (connector-check 00:25)

1 client (ChatGPT, exact callback above); 1 grant (chatgpt, 5e8651c8, active, refresh_count
2); codes 1 used / 0 live; refresh tokens 1 active / 2 rotated; access tokens 0 live (last
expired 00:22:59; ChatGPT refreshes on next use). chatgpt restricted, participate
full-spectrum only, 0 active bearer credentials; ops-r6-check no grants, 0 credentials.
1 owner passkey, 0 live owner sessions, 0 live enrollment codes.

## Remaining

- Done 00:31: connector-check deleted (owner staged exactly that change; applied with
  accept-deploy). Nothing staged; relay stayed on 4341785e.
- Collaboration stays in full-spectrum; no other grants.
