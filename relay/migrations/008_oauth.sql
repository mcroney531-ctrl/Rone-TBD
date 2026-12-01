-- 008: OAuth front door for restricted agents (ChatGPT), plus owner passkeys.
--
-- Additive only: new tables, no change to existing columns, so an application
-- that predates this migration keeps working on the migrated schema.
--
-- Every secret is stored as a SHA-256 hash: codes, access and refresh tokens,
-- enrollment codes, owner sessions, WebAuthn challenges. Nothing here grants
-- authority by itself: an OAuth token resolves to an agent, and that agent's
-- R6 access (agents.scope, agent_project_access) is checked on every call.

create table oauth_clients (
  client_id      text primary key,
  client_name    text,
  redirect_uris  jsonb not null,
  metadata       jsonb not null,
  created_at     timestamptz not null default now(),
  last_used_at   timestamptz
);

-- An authorization request waiting for the owner's passkey approval.
create table oauth_pending_requests (
  request_hash    text primary key,
  client_id       text not null references oauth_clients(client_id) on delete cascade,
  redirect_uri    text not null,
  code_challenge  text not null,
  state           text,
  scopes          text[] not null,
  resource        text not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  consumed_at     timestamptz
);

create table oauth_grants (
  grant_id        text primary key default encode(gen_random_bytes(16), 'hex'),
  agent_id        text not null references agents(agent_id),
  client_id       text not null references oauth_clients(client_id),
  scopes          text[] not null,
  resource        text not null,
  created_at      timestamptz not null default now(),
  -- Last successful authenticated Relay tool call. Token refreshes do not touch it.
  last_used_at    timestamptz,
  refresh_count   integer not null default 0,
  last_refresh_at timestamptz,
  revoked_at      timestamptz,
  revoked_reason  text
);
create index idx_oauth_grants_active on oauth_grants(agent_id) where revoked_at is null;

create table oauth_codes (
  code_hash       text primary key,
  client_id       text not null references oauth_clients(client_id) on delete cascade,
  agent_id        text not null references agents(agent_id),
  scopes          text[] not null,
  redirect_uri    text not null,
  code_challenge  text not null,
  resource        text not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  -- Set when the code is exchanged, so a replayed code can revoke what it produced.
  grant_id        text references oauth_grants(grant_id)
);

create table oauth_access_tokens (
  token_hash  text primary key,
  grant_id    text not null references oauth_grants(grant_id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index idx_oauth_access_tokens_grant on oauth_access_tokens(grant_id);

-- Rotated refresh tokens are kept for as long as their grant is active, so reuse
-- is detectable at any point in the grant's lifetime.
create table oauth_refresh_tokens (
  token_hash  text primary key,
  grant_id    text not null references oauth_grants(grant_id) on delete cascade,
  status      text not null check (status in ('active', 'rotated', 'revoked')),
  created_at  timestamptz not null default now(),
  rotated_at  timestamptz
);
create index idx_oauth_refresh_tokens_grant on oauth_refresh_tokens(grant_id);

-- Diagnostic only: keyed fingerprints of ChatGPT's x-openai-session header.
-- Never used for authorization.
create table oauth_grant_sessions (
  grant_id     text not null references oauth_grants(grant_id) on delete cascade,
  fingerprint  text not null,
  first_seen   timestamptz not null default now(),
  last_seen    timestamptz not null default now(),
  calls        integer not null default 1,
  primary key (grant_id, fingerprint)
);

create table owner_passkeys (
  credential_id  text primary key,
  public_key     bytea not null,
  counter        bigint not null default 0,
  transports     text[],
  label          text,
  created_at     timestamptz not null default now(),
  last_used_at   timestamptz,
  revoked_at     timestamptz
);

-- One-time codes minted by the CLI (database access required). No HTTP endpoint creates them.
create table owner_enrollment_codes (
  code_hash   text primary key,
  purpose     text not null check (purpose in ('enroll', 'recover')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table owner_sessions (
  session_hash  text primary key,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz
);

-- Single-use WebAuthn challenges, each bound to one purpose and subject. The
-- application stores only each challenge's SHA-256 here, never the challenge itself.
create table webauthn_challenges (
  challenge   text primary key,
  purpose     text not null check (purpose in ('register', 'login', 'consent')),
  bound_to    text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

-- Audit trail for grant and passkey changes. Separate from `events`, which is
-- per-project and per-agent; these actions belong to neither.
create table audit_log (
  audit_id    bigserial primary key,
  kind        text not null,
  actor       text not null,
  payload     jsonb not null default '{}',
  created_at  timestamptz not null default now()
);
create index idx_audit_log_kind on audit_log(kind, created_at);
