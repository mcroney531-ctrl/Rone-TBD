// Read-only production inspection for Stage 2 connector registration (temporary service).
// Prints OAuth clients with their registered redirect URIs (protocol data, not secrets),
// pending requests, grants, token/code counts, restricted credentials, owner state and
// OAuth/owner audit kinds. Prints no token, code, hash or secret; ids are cut to 8 chars.
import pg from "pg";
const log = (...a) => console.log("REH", ...a);
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const q = async (s) => (await c.query(s)).rows;
const j = (x) => JSON.stringify(x);
log("clients", j(await q(`select left(client_id,8) id8, client_name, redirect_uris, metadata->'grant_types' grant_types,
  metadata->>'token_endpoint_auth_method' auth, created_at, last_used_at from oauth_clients order by created_at`)));
log("pending", j(await q(`select left(client_id,8) client8, redirect_uri, scopes, resource, created_at, expires_at, consumed_at,
  case when consumed_at is not null then 'consumed' when expires_at <= now() then 'expired' else 'LIVE' end state from oauth_pending_requests order by created_at`)));
log("grants", j(await q(`select left(grant_id,8) id8, agent_id, left(client_id,8) client8, scopes, resource, created_at, last_used_at,
  refresh_count, last_refresh_at, revoked_at, revoked_reason from oauth_grants order by created_at`)));
log("codes", j((await q(`select count(*)::int total, count(*) filter (where used_at is null and expires_at > now())::int live from oauth_codes`))[0]));
log("access_tokens", j((await q(`select count(*)::int total, count(*) filter (where expires_at > now())::int live from oauth_access_tokens`))[0]));
log("refresh_tokens", j(await q(`select status, count(*)::int n from oauth_refresh_tokens group by status order by status`)));
log("grant_sessions", j(await q(`select left(grant_id,8) grant8, first_seen, last_seen, calls from oauth_grant_sessions order by first_seen`)));
log("restricted", j(await q(`select a.agent_id, a.scope,
  (select count(*) from agent_credentials c where c.agent_id=a.agent_id and c.revoked_at is null)::int active_creds,
  (select json_agg(json_build_object('project',project_id,'access',access)) from agent_project_access p where p.agent_id=a.agent_id) grants
  from agents a where a.scope='restricted' order by a.agent_id`)));
log("owner", j((await q(`select (select count(*) from owner_passkeys where revoked_at is null)::int passkeys,
  (select count(*) from owner_sessions where revoked_at is null and expires_at > now())::int live_sessions,
  (select count(*) from owner_enrollment_codes where used_at is null and expires_at > now())::int live_codes`))[0]));
log("audit", j(await q(`select created_at, kind, actor from audit_log where created_at > now() - interval '6 hours' order by created_at`)));
await c.end();
log("DONE");
