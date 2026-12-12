// Owner enrollment provisioning/inspection for production (temporary service).
// MODE=install: runs the relay's own CLI, `owner-code enroll --hash $OWNER_HASH` (hash only; the
//               plaintext code never leaves the owner's browser tab).
// MODE=inspect: read-only counts for owner passkeys, codes, sessions, OAuth rows and owner audit events.
// Never prints hashes beyond an 8-character prefix, credential ids beyond 8 characters, or any secret.
import { execFileSync } from "node:child_process";
import pg from "pg";
const mode = process.env.MODE;
const log = (...a) => console.log("REH", ...a);
if (mode === "install") {
  const h = String(process.env.OWNER_HASH ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) { log("FAIL OWNER_HASH must be 64 hex chars"); process.exit(1); }
  log("installing enroll code for hash prefix", h.slice(0, 8));
  execFileSync("node", ["dist/scripts/ownerCode.js", "enroll", "--hash", h], { stdio: "inherit" });
}
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const one = async (q) => (await c.query(q)).rows;
log("passkeys", JSON.stringify(await one(`select left(credential_id,8) as id8, label, created_at, last_used_at, revoked_at from owner_passkeys order by created_at`)));
log("codes", JSON.stringify(await one(`select left(code_hash,8) as h8, purpose, created_at, expires_at, used_at,
  case when used_at is not null then 'used' when expires_at <= now() then 'expired' else 'LIVE' end as state from owner_enrollment_codes order by created_at`)));
log("sessions", JSON.stringify(await one(`select count(*) filter (where revoked_at is null and expires_at > now())::int as live, count(*)::int as total from owner_sessions`)));
log("oauth", JSON.stringify((await one(`select
  (select count(*) from oauth_clients)::int clients, (select count(*) from oauth_grants)::int grants,
  (select count(*) from oauth_codes)::int codes, (select count(*) from oauth_access_tokens)::int access_tokens,
  (select count(*) from oauth_refresh_tokens)::int refresh_tokens, (select count(*) from oauth_pending_requests)::int pending,
  (select count(*) from agent_credentials c join agents a on a.agent_id=c.agent_id where a.scope='restricted' and c.revoked_at is null)::int active_restricted_credentials`))[0]));
log("audit", JSON.stringify(await one(`select created_at, kind, actor from audit_log where kind like 'owner.%' order by created_at`)));
await c.end();
log("DONE mode=" + mode);
