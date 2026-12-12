# Unexplained railway-ssh log entries on relay — 2026-12-12

Status: CLOSED 2026-12-12 as explained dashboard activity (owner account, caller "dashboard",
background process). No credential rotation. Railway support inquiry optional, non-blocking.
OAuth Stage 1 resumed under the original approval.
acceptance, owner enrollment and connector registration are blocked until resolved.

Project agent-relay-cockpit, environment production, service relay
(a8962ef9-5063-4e44-8c75-43efe853ad62). Times UTC. Logs captured ~20:05 UTC.

## Deploy-log entries (verbatim)

Deployment d250dbaa-6b0e-4d84-8af5-0476d73440e0 (02bb57b, OAuth off; created 19:36:49,
container start 19:37:18, listening 19:37:19):

    19:40:26.592931 [railway-ssh] shell session started
    19:40:26.593089 [railway-ssh] SSH connected
    19:52:25.599559 Stopping Container        (replaced by ef400bf1; no "session ended" line)

Deployment ef400bf1-293c-4db9-b9f8-a6efc5392a9e (02bb57b, OAUTH_ENABLED=true; created
19:51:53, container start 19:52:16, "oauth enabled" 19:52:17):

    19:52:22.814005 [railway-ssh] SSH connected
    19:52:22.814010 [railway-ssh] shell session started
    20:00:01.074168 [railway-ssh] shell session ended (exit -1, 7m34s)
    20:00:01.074172 [railway-ssh] SSH disconnected (connection closed)

## Observations

- One shell was open on d250dbaa from 19:40:26 until that container was replaced. A shell
  opened on ef400bf1 5s after it started (3s before d250dbaa stopped) and ended at
  20:00:01 with "connection closed". The pattern fits one client holding a shell on the
  relay service and reconnecting to the new deployment, not two independent logins.
- No railway-ssh entries on any other relay deployment since 2026-12-01, on Postgres, or on
  oauth-setup.
- Railway status at the time: "SSH access issues for some users" (partial outage, API,
  identified 19:21 UTC; saved SSH keys missing).
- The operator (Rone) did not knowingly open a shell. This session's Railway tool calls
  between 19:30 and 20:00 were reads, variable/service changes on oauth-setup, and the
  19:51:45 accept-deploy that created ef400bf1; none executes a command in a container.
- All deployments in the window were created by the owner account (the MCP tools act as it).
- HTTP log 19:30-20:00: only expected traffic (this session's curl probes, the claude-a
  kickoff from Claude desktop at 19:47:51, oauth-setup's refusal check at 19:49:42 -> 401).
- DB inspect 19:55: no unexpected change; 0 OAuth clients/grants/codes/tokens/passkeys;
  0 active restricted credentials.

## Network flows (RailQL flows, relay, 19:30-20:15 UTC)

The only internet UDP flows from relay were the SSH transport: the container's outbound
connection to 162.220.234.89:4433 (d250dbaa) and 162.220.234.175:4434 (ef400bf1).

| | d250dbaa | ef400bf1 |
|---|---|---|
| connect | 19:40:22 out 4173 B/8 pkts, in 3219 B/7 | 19:52:22 out 4168 B/8, in 3296 B/8 |
| +10 s | in 1439 B | in 1439 B |
| +20 s | out 1372 B | out 1372 B |
| +51 s | out 1387 B, in 151 B | out 1387 B, in 151 B |
| +71 s | out 1395 B | out 1395 B |
| +3m02s | out 218 B, in 1388 B | out 218 B, in 1388 B |
| +3m12s | in 1469 B | in 1469 B |
| +6m24s | out 140 B, in 1407 B | out 140 B, in 1407 B |
| otherwise | 67 B out / 70-82 B in every 10 s | same |
| end | last flow 19:52:19 (container stopped) | last flow 19:59:52; log "ended" 20:00:01 |

Both sessions show the same byte schedule at the same offsets: 10-second keepalives
plus a few identical ~1.4 KB exchanges. That is protocol behaviour of one client
implementation, not interactive use. No burst large enough to carry an environment dump,
a file or query output appears in either session. Payload is encrypted, so this cannot
rule out a tiny command; it does make bulk reading through the shell unlikely.

## Workspace audit log (read by the owner in the dashboard, ~20:30 UTC)

    19:40:22 UTC  ContainerAccess.shell  agent-relay-cockpit production  by <owner account>
    19:52:22 UTC  ContainerAccess.shell  agent-relay-cockpit production  by <owner account>

Both match the SSH flow start times to the second. No other ContainerAccess events in
the log; the deploys at 19:42:59, 19:49:12, 19:54:53 and 20:06:56 have none. Every other
event that day is Deployment.created by the owner account or Service.removed by Railway
System (the two temporary check-service deletions). The shells were opened with the
owner's own Railway identity: dashboard session, CLI login or an API token/connector
acting as the owner.

Event detail for 19:40:22 (event 7ad57e34-69cc-4384-ad8d-1c4c5a5b6286), as shown in the
dashboard (source IP withheld here):

    target kind deployment, deployment d250dbaa..., service relay, scope "shell"
    caller "dashboard", grantedVia "member", fingerprint "" (no SSH key)
    Railway note: "No session information available. The user initiated the event, but the
    action was executed off-session by a background process."

Conclusion: the shells were opened by Railway's dashboard under the owner's own member
access, not by the CLI (no key fingerprint), an API token, a connector or another
identity. Combined with the identical automated traffic and no meaningful data transfer,
this is classified benign: dashboard-originated background shell. Which dashboard feature
opened it, and why, is unknown (optional question to Railway). No credential rotation.

## Actions

- 20:06 OAUTH_ENABLED=false set on relay; deployment bd7e0090-684d-43cf-b48c-fb459e738e6f
  live 20:07:21 with no "oauth enabled" line and no railway-ssh entries. /healthz 200;
  OAuth discovery, protected-resource, /authorize, /register, /token and /owner/* all 404;
  unauthenticated /mcp 401. Other relay variables unchanged.
- Pending: owner's manual checks (agent sessions, Railway dashboard agent, tokens/SSH
  keys/members, terminal history, activity feed, email). Then either a positive
  explanation, or a Railway support question plus precautionary rotation of the database
  password and fingerprint key.

## Closure

Accepted by the strategic reviewer (via Rone), ~20:40 UTC: audit evidence identifies the
owner account, caller "dashboard", membership authorization and background execution;
with the automated traffic pattern this is explained dashboard activity, not unauthorized
access. Investigation closed; no rotation; evidence preserved here. Which dashboard
feature opened the shell is unknown and not a blocker. Next: restore OAUTH_ENABLED=true
and repeat Stage 1 checks and a fresh 30-minute soak.
