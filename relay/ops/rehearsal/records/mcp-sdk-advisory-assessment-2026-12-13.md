# MCP SDK 1.30.0 advisories — production relay applicability (read-only assessment)

2026-12-13. Separate from pilot #2, prioritized per the strategic reviewer. Method: the
relay's request path (relay 02bb57b, src/index.ts, src/oauth/*) read against a source diff
of @modelcontextprotocol/sdk 1.30.0 (relay) vs 1.32.2 (fixed) for the modules the relay
uses. Advisory texts were not retrievable from this session (GitHub advisory API blocked);
titles are from npm audit. No change made to the relay.

| Advisory (npm audit title) | Fix in 1.32.2 | Relay path | Applicability |
|---|---|---|---|
| GHSA-f897 transports don't limit body size or batch length | streamable transport reads the body with a size cap; batches capped (MAX_BATCH_SIZE) | /mcp authenticates first (401 otherwise), then passes the body already parsed by express.json() (100 kB default) to handleRequest | Body size: not reachable (express bounds it; the transport doesn't read the stream). Batch length: only authenticated callers, within 100 kB. Low |
| GHSA-46jr one request within the default size limit can exhaust memory during validation | same transport changes | as above: after auth, body <= 100 kB | Authenticated callers only (our agents + the restricted chatgpt grant). Low |
| GHSA-rvq5 bearer auth accepted tokens issued for another service | requireBearerAuth gains expectedResource check | relay does not use requireBearerAuth on /mcp; its own verify() requires the grant's resource == the configured resource and agent == chatgpt; tokens are opaque, relay-issued and looked up by hash | Not applicable |
| GHSA-22jm experimental tasks not tied to session | tasks | relay uses no tasks API | Not applicable |
| GHSA-6prh client transports follow cross-origin redirects | client | relay production code uses no SDK client | Not applicable (fixed in the bridge) |
| GHSA-6qxp OAuth client sends credentials to server-chosen AS | client OAuth | relay is the AS, not an OAuth client | Not applicable |

mcpAuthRouter's authorize/token/register handlers: no code differences between the versions.

Conclusion: no exploitable production path identified; nothing warrants intervention ahead of
pilot #2. Residual exposure is low and limited to authenticated callers sending batched
requests within 100 kB. Recommend upgrading the relay to 1.32.2 as routine maintenance
through the normal gated process (tests, backup, quiet window, live checks, soak). Caveat:
based on titles plus a source diff, not the full advisory texts.
