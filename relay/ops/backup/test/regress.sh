#!/usr/bin/env bash
# Regression tests for the backup tooling, against a real Postgres server, with synthetic data only.
#   ADMIN_URL   superuser connection to a THROWAWAY server (creates and drops rg_* databases and the
#               relay_backup role). Never point this at production.
#   SMOKE_CMD   optional: command that runs drill-smoke.mjs (needs the relay build); smoke cases are
#               skipped without it.
# R2 is replaced by a local directory; healthchecks pings are captured by a stub curl on PATH.
# Each case prints "TEST ok|FAIL <name>"; the last line is "TEST SUMMARY <ok> ok, <failed> failed".
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
A="${ADMIN_URL:?ADMIN_URL (superuser, throwaway server) is required}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
okn=0; badn=0
pass() { echo "TEST ok   $1"; okn=$((okn+1)); }
flunk() { echo "TEST FAIL $1"; badn=$((badn+1)); [ -z "${2:-}" ] || { grep -E 'FAIL|refused|FAILED|ERROR|error' <<<"$2" | grep -v 'check aborted' | head -8; } | sed 's/^/     | /'; }
q() { psql "$1" -XAtq -v ON_ERROR_STOP=1 -c "$2"; }
url() { source "$HERE/lib.sh"; url_with_db "$A" "$1"; }
R="$(url rg_relay)"; O="$(url rg_other)"; TG="$(url rg_target)"

# ---------- fixtures ----------
mkdir -p "$T/bin" "$T/r2/nightly" "$T/r2/pre-migration" "$T/r2/drill" "$T/r2/status"
printf '#!/bin/sh\necho "$*" >> %s/hc.log\n' "$T" > "$T/bin/curl"; chmod +x "$T/bin/curl"
export PATH="$T/bin:$PATH" HC_PING_URL="https://hc.invalid/check" R2_ROOT="$T/r2"
if age-keygen -pq -o "$T/owner.key" 2>/dev/null; then OWNER_KIND=post-quantum; else age-keygen -o "$T/owner.key" 2>/dev/null; OWNER_KIND=x25519; fi
export AGE_RECIPIENT="$(age-keygen -y "$T/owner.key")"
ssh-keygen -q -t ed25519 -N '' -C test-signer -f "$T/sign"; ssh-keygen -q -t ed25519 -N '' -C impostor -f "$T/impostor"
printf 'fs-relay-backup namespaces="fs-relay-backup" %s\n' "$(cat "$T/sign.pub")" > "$T/allowed"
export ALLOWED_SIGNERS_FILE="$T/allowed" BACKUP_SIGNING_KEY="$(base64 -w0 "$T/sign")"
PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export BACKUP_ROLE_PASSWORD="$PW" OWNER_DATABASE_URL="$R"
[[ "$R" =~ ^(postgres(ql)?://)([^@/]*@)?(.*)$ ]] || { echo "cannot parse ADMIN_URL"; exit 2; }
export BACKUP_DATABASE_URL="${BASH_REMATCH[1]}relay_backup:$PW@${BASH_REMATCH[4]}"
echo "TEST info: server $(q "$A" 'show server_version'), age $(age --version), owner key $OWNER_KIND"

reset_cluster() {
  for d in rg_relay rg_other rg_target rg_noconn; do q "$A" "drop database if exists $d with (force)" >/dev/null; done
  if [ "$(q "$A" "select count(*) from pg_roles where rolname='relay_backup'")" = 1 ]; then
    for d in $(q "$A" "select datname from pg_database where datallowconn"); do psql "$(url "$d")" -XAtq -c 'drop owned by relay_backup' >/dev/null 2>&1; done
    q "$A" 'drop role relay_backup' >/dev/null
  fi
  q "$A" 'create database rg_relay' >/dev/null; q "$A" 'create database rg_other' >/dev/null; q "$A" 'create database rg_target' >/dev/null
  psql "$O" -XAtq -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
create schema extra; create table extra.secret (x int); create table public.secret2 (x int);
SQL
  psql "$R" -XAtq -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
create extension if not exists pgcrypto;
create table schema_migrations (filename text primary key);
insert into schema_migrations values ('001_init.sql'), ('008_oauth.sql');
create table agents (agent_id text primary key, display_name text not null default 'x', kind text not null default 'other', created_at timestamptz not null default now());
create table agent_credentials (credential_id text primary key default encode(gen_random_bytes(16),'hex'), agent_id text not null references agents, token_hash text not null unique, label text, created_at timestamptz not null default now(), last_used_at timestamptz, revoked_at timestamptz);
create table projects (project_id text primary key, name text, created_at timestamptz not null default now());
create table events (event_id text primary key default encode(gen_random_bytes(8),'hex'), project_id text references projects, seq bigserial, payload jsonb);
create table messages (message_id text primary key default encode(gen_random_bytes(8),'hex'), seq bigserial, body jsonb);
create table oauth_clients (client_id text primary key);
create table oauth_grants (grant_id text primary key, agent_id text references agents, client_id text references oauth_clients);
create table oauth_access_tokens (token_hash text primary key, grant_id text not null references oauth_grants on delete cascade);
create table audit_log (audit_id bigserial primary key, kind text);
-- A body whose lines look like pg_dump boilerplate: normalization must leave them alone.
create function public.boilerplate_lookalike() returns text language plpgsql as $$
begin
-- this comment is inside a body
SET x = 1;
  return 'ok';
end $$;
-- A different $tag$ inside a body (in a string) must not end the body for the normalizer.
create function public.nested_tag() returns void language plpgsql as $function$
begin
  perform '$other$';
SET search_path = public;
end $function$;
comment on schema public is 'uses $function$ quoting';
comment on table agents is 'line one
SET x = 1;
end';
insert into agents (agent_id) select 'a' || g from generate_series(1, 20) g;
insert into agent_credentials (agent_id, token_hash) select 'a' || g, md5(g::text) from generate_series(1, 20) g;
insert into projects values ('p1', 'one');
insert into events (project_id, payload) select 'p1', jsonb_build_object('n', g) from generate_series(1, 500) g;
insert into messages (body) select jsonb_build_object('n', g) from generate_series(1, 50) g;
insert into oauth_clients values ('c1'); insert into oauth_grants values ('g1', 'a1', 'c1');
insert into oauth_access_tokens values ('h1', 'g1'), ('h2', 'g1');
insert into audit_log (kind) values ('x'), ('y');
SQL
  rm -f "$T"/r2/*/* "$T/hc.log"
}
run() { local out rc=0; out="$("$@" 2>&1)" || rc=$?; printf '%s' "$out" > "$T/last.out"; return $rc; }
last() { cat "$T/last.out"; }
objects() { q "$TG" "select (select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_toast') + (select count(*) from pg_namespace where nspname not in ('public','information_schema') and nspname !~ '^pg_')"; }
fresh_target() { q "$A" 'drop database if exists rg_target with (force)' >/dev/null; q "$A" 'create database rg_target' >/dev/null; }

# Simulates Rone's PC: decrypt a backup with the owner key, re-encrypt it to the restore job's one-time key.
handoff() { # handoff <restore log> <backup file or archive dir> [raw]   (BEFORE_UPLOAD: optional command)
  local log="$1" src="$2" otk obj
  for _ in $(seq 1 100); do grep -q "UPLOAD AS" "$log" 2>/dev/null && break; sleep 0.2; done
  [ -z "${BEFORE_UPLOAD:-}" ] || eval "$BEFORE_UPLOAD"
  otk="$(grep -o 'age1[0-9a-z]*' "$log" | head -1)"; obj="$(grep -o 'drill/restore-[^ ]*' "$log" | head -1)"
  if [ "${3:-}" = raw ]; then tar -C "$src" -cf - manifest.json manifest.json.sig schema.sql data.dump | age -r "$otk" -o "$T/r2/$obj"
  else age -d -i "$T/owner.key" "$src" | age -r "$otk" -o "$T/r2/$obj"; fi
}
restore_with() { # restore_with <selected key> <mode> <src> [raw]; result in $T/last.out
  fresh_target
  TARGET_DATABASE_URL="$TG" RESTORE_MODE="$2" RESTORE_BACKUP_KEY="$1" RAILWAY_DEPLOYMENT_ID="rg$RANDOM$RANDOM" RESTORE_WAIT_MIN=1 \
    bash "$HERE/restore.sh" > "$T/restore.log" 2>&1 & local p=$!
  handoff "$T/restore.log" "$3" "${4:-}"
  local rc=0; wait $p || rc=$?; cp "$T/restore.log" "$T/last.out"; return $rc
}
unpack() { rm -rf "$T/x"; mkdir "$T/x"; age -d -i "$T/owner.key" "$1" | tar -C "$T/x" -xf -; }
resign() { rm -f "$T/x/manifest.json.sig"; ssh-keygen -Y sign -q -f "$1" -n fs-relay-backup "$T/x/manifest.json" </dev/null >/dev/null && [ -s "$T/x/manifest.json.sig" ] || echo "TEST harness: could not sign" >&2; }

# ======================= role =======================
reset_cluster
# Full ACL items (grantee, grantor, privilege, grant option) the PUBLIC revocations touch: every other
# database, template databases included, and the large-object creators.
acl_state() {
  q "$A" "select coalesce(string_agg(x, ',' order by x), '') from (select d.datname || ':' || a.grantee || ':' || a.grantor || ':' || a.privilege_type || ':' || a.is_grantable as x
            from pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
           where d.datname <> 'rg_relay') s" || return 1
  q "$R" "select coalesce(string_agg(x, ',' order by x), '') from (select p.oid::regprocedure::text || ':' || a.grantee || ':' || a.grantor || ':' || a.privilege_type || ':' || a.is_grantable as x
            from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           where p.oid in ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure, 'lo_from_bytea(oid,bytea)'::regprocedure)) s"
}
BEFORE_ACL="$(acl_state)"
if run bash "$HERE/setup-role.sh" && grep -q 'SETUP RESULT: VERIFIED' "$T/last.out"; then pass "setup: creates the role and verifies it ($(grep -c ' ok ' "$T/last.out") checks ok)"; else flunk "setup: clean server" "$(last)"; fi
grep -q 'BEFORE login roles' "$T/last.out" && grep -q 'BEFORE database rg_other acl=' "$T/last.out" && grep -q 'BEFORE function lo_create(oid) acl=' "$T/last.out" \
  && pass "setup: prints the before-state of everything it revokes" || flunk "setup: before-state missing" "$(last)"
REVERSAL="$(sed -n 's/.*REVERSAL //p' "$T/last.out")"
[ "$(acl_state)" != "$BEFORE_ACL" ] || flunk "setup: revocations changed nothing"
psql "$R" -XAtq -v ON_ERROR_STOP=1 -c "$REVERSAL" >/dev/null 2>&1 || flunk "setup: reversal SQL did not apply" "$REVERSAL"
[ "$(acl_state)" = "$BEFORE_ACL" ] && ! grep -qv -E '^grant (connect on database .* to public|execute on function lo_(create|creat|from_bytea)\(.*\) to public);$' <<<"$REVERSAL" \
  && pass "setup: printed reversal restores the prior ACL entries exactly, grantor and grant option included ($(wc -l <<<"$REVERSAL") statements, PUBLIC only)" \
  || flunk "setup: reversal not exact" "$(sed 's/^/error rev: /' <<<"$REVERSAL" | cat -A; diff <(tr ',' '\n' <<<"$BEFORE_ACL") <(acl_state | tr ',' '\n') | sed 's/^/error diff: /' | head -6)"
run bash "$HERE/setup-role.sh" || flunk "setup: re-applying after reversal" "$(last)"
[ "$(q "$O" "select has_database_privilege('relay_backup', 'rg_other', 'CONNECT')")" = f ] && pass "setup: CONNECT to other databases revoked from PUBLIC" || flunk "setup: other-database CONNECT still allowed"
grep -q "connection refused by privilege" "$T/last.out" && pass "verify: connection to another database actually refused" || flunk "verify: no live connection refusal" "$(last)"

q "$R" 'grant insert on messages to relay_backup' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: INSERT on a table other than the first must fail" "$(last)" || { grep -q "write privilege on relation public.messages" "$T/last.out" && grep -q "ALLOWED: insert into public.messages" "$T/last.out" && pass "verify: INSERT grant on a later table caught (audit and live attempt)" || flunk "verify: INSERT caught for the wrong reason" "$(last)"; }
q "$R" 'revoke insert on messages from relay_backup' >/dev/null

q "$R" 'grant update (body) on messages to public' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: column-level UPDATE via PUBLIC must fail" "$(last)" || pass "verify: column-level UPDATE granted to PUBLIC caught"
q "$R" 'revoke update (body) on messages from public' >/dev/null

q "$O" 'grant create on schema extra to public' >/dev/null
run bash "$HERE/verify-role.sh" && pass "verify: CREATE on a non-public schema elsewhere is harmless while CONNECT is refused" || flunk "verify: unexpected failure with CONNECT refused" "$(last)"
q "$A" 'grant connect on database rg_other to public' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: CREATE on a non-public schema in a reachable database must fail" "$(last)" || { grep -q 'CREATE on schema extra' "$T/last.out" && pass "verify: CREATE on non-public schema in another database caught" || flunk "verify: wrong reason" "$(last)"; }
q "$O" 'revoke create on schema extra from public' >/dev/null; q "$A" 'revoke connect on database rg_other from public' >/dev/null

q "$R" 'grant execute on function lo_create(oid) to public' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: large-object creation must fail" "$(last)" || { grep -q 'large-object creator lo_create' "$T/last.out" && grep -q 'ALLOWED: select lo_create' "$T/last.out" && pass "verify: large-object creation caught (audit and live attempt)" || flunk "verify: wrong reason" "$(last)"; }
q "$R" 'revoke execute on function lo_create(oid) from public' >/dev/null

q "$R" "create function public.sd_write() returns void language sql security definer as \$\$ insert into audit_log (kind) values ('sd') \$\$" >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: executable SECURITY DEFINER writer must fail" "$(last)" || { grep -q 'SECURITY DEFINER routine sd_write' "$T/last.out" && pass "verify: executable SECURITY DEFINER routine caught" || flunk "verify: wrong reason" "$(last)"; }
q "$R" 'drop function public.sd_write()' >/dev/null

[ "$(q "$A" "select has_database_privilege('relay_backup', 'template1', 'CONNECT')")" = f ] && pass "setup: CONNECT revoked on template1 too" || flunk "setup: template1 still connectable"
q "$A" 'grant connect on database template1 to public' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: a reachable template database must be audited" "$(last)" || { grep -q 'database template1: can execute large-object creator' "$T/last.out" && pass "verify: reachable template1 is audited (large-object creation there caught)" || flunk "verify: template1 wrong reason" "$(last)"; }
q "$A" 'revoke connect on database template1 from public' >/dev/null
grep -q 'template0: template with connections disabled; refused' "$T/last.out" && pass "verify: template0 (connections disabled) proven refused by a live attempt" || flunk "verify: template0 not covered" "$(last)"

if [ "$(q "$A" "select current_setting('server_version_num')::int >= 150000")" = t ]; then
  q "$A" 'grant alter system on parameter work_mem to relay_backup' >/dev/null
  run bash "$HERE/verify-role.sh" && flunk "verify: ALTER SYSTEM grant must fail" "$(last)" || { grep -q 'parameter grant: ALTER SYSTEM on work_mem' "$T/last.out" && pass "verify: ALTER SYSTEM parameter grant caught" || flunk "verify: parameter grant wrong reason" "$(last)"; }
  q "$A" 'revoke alter system on parameter work_mem from relay_backup' >/dev/null
fi
q "$A" "alter role relay_backup in database rg_relay set work_mem = '1MB'" >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: stored role setting must fail" "$(last)" || { grep -q 'role setting: rg_relay work_mem=1MB' "$T/last.out" && pass "verify: stored per-database role setting caught" || flunk "verify: role setting wrong reason" "$(last)"; }
run bash "$HERE/setup-role.sh" && flunk "setup: must refuse a role with a per-database setting" "$(last)" || { grep -q 'nothing else was changed' "$T/last.out" && [ "$(q "$A" "select rolcanlogin from pg_roles where rolname='relay_backup'")" = f ] && pass "setup: pre-audit refuses a per-database role setting it would not remove (role left without LOGIN)" || flunk "setup: per-db setting" "$(last)"; }
q "$A" "alter role relay_backup in database rg_relay reset all" >/dev/null; q "$A" 'alter role relay_backup login' >/dev/null

psql "$BACKUP_DATABASE_URL" -XAtq -c 'select pg_sleep(15)' >/dev/null 2>&1 & S=$!
for _ in $(seq 1 50); do [ "$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")" -ge 1 ] && break; sleep 0.1; done
run bash "$HERE/setup-role.sh" && flunk "setup: must refuse while a relay_backup session is connected" "$(last)" || { grep -q 'session(s) are connected' "$T/last.out" && pass "setup: refuses while a relay_backup session is connected" || flunk "setup: session refusal" "$(last)"; }
kill $S 2>/dev/null; q "$A" "select pg_terminate_backend(pid) from pg_stat_activity where usename='relay_backup'" >/dev/null; wait $S 2>/dev/null

q "$A" 'create role rg_deleg nologin' >/dev/null; q "$A" 'grant connect on database rg_other to rg_deleg with grant option' >/dev/null
psql "$O" -XAtq -c 'set role rg_deleg' -c 'grant connect on database rg_other to public' >/dev/null
before="$(acl_state)"
run bash "$HERE/setup-role.sh" && flunk "setup: a PUBLIC grant from a delegated grantor must refuse" "$(last)" || {
  grep -q 'granted by a role other than the owner' "$T/last.out" && grep -q 'nothing in it was applied' "$T/last.out" && [ "$(acl_state)" = "$before" ] \
    && pass "setup: refuses (transaction rolled back, ACLs unchanged) when a PUBLIC permission came from a delegated grantor" || flunk "setup: delegated grantor" "$(last)"; }
psql "$O" -XAtq -c 'set role rg_deleg' -c 'revoke connect on database rg_other from public' >/dev/null
q "$A" 'revoke connect on database rg_other from rg_deleg cascade' >/dev/null; q "$A" 'drop role rg_deleg' >/dev/null; q "$A" 'alter role relay_backup login' >/dev/null

q "$A" 'create database rg_noconn' >/dev/null; q "$A" 'grant connect on database rg_noconn to relay_backup' >/dev/null; q "$A" 'alter database rg_noconn allow_connections false' >/dev/null
run bash "$HERE/verify-role.sh" && flunk "verify: an inspection that cannot complete must fail" "$(last)" || { grep -q 'rg_noconn: audit could not complete' "$T/last.out" && pass "verify: a database that cannot be inspected fails the check" || flunk "verify: wrong reason" "$(last)"; }
q "$A" 'alter database rg_noconn allow_connections true' >/dev/null; q "$A" 'drop database rg_noconn' >/dev/null

before="$(q "$A" "select rolpassword from pg_authid where rolname='relay_backup'")"
q "$R" 'grant insert on events to relay_backup' >/dev/null
NEWPW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"; BACKUP_ROLE_PASSWORD="$NEWPW" BACKUP_DATABASE_URL="${BACKUP_DATABASE_URL/:$PW@/:$NEWPW@}" run bash "$HERE/setup-role.sh" && flunk "setup: re-run over an unsafe role must refuse" "$(last)" || {
  [ "$before" = "$(q "$A" "select rolpassword from pg_authid where rolname='relay_backup'")" ] && grep -q 'nothing else was changed' "$T/last.out" \
    && [ "$(q "$A" "select rolcanlogin from pg_roles where rolname='relay_backup'")" = f ] && ! psql "$BACKUP_DATABASE_URL" -XAtqc 'select 1' >/dev/null 2>&1 \
    && [ "$(grep -c 'SETUP RESULT:' "$T/last.out")" = 1 ] && grep -q 'SETUP RESULT: LOCKED OUT' "$T/last.out" \
    && pass "setup: re-key over an unsafe role disables its login first, refuses, and changes nothing else (old password refused live)" || flunk "setup: unsafe re-key" "$(last)"; }
q "$R" 'revoke insert on events from relay_backup' >/dev/null; q "$A" 'alter role relay_backup login' >/dev/null

# Configuration that setup cannot use is refused before any change.
before="$(acl_state)|$(q "$A" "select rolcanlogin::text || rolpassword from pg_authid where rolname='relay_backup'")"
BACKUP_DATABASE_URL="${BACKUP_DATABASE_URL/:$PW@/@}" run bash "$HERE/setup-role.sh"; rc=$?
[ "$rc" = 2 ] && grep -q 'nothing was changed' "$T/last.out" && [ "$before" = "$(acl_state)|$(q "$A" "select rolcanlogin::text || rolpassword from pg_authid where rolname='relay_backup'")" ] \
  && pass "setup: a backup URL without a password is refused before any change" || flunk "setup: unusable URL (rc=$rc)" "$(last)"
# Passes the shape check, but libpq rejects it (unclosed IPv6 bracket): must also be refused before any change.
BACKUP_DATABASE_URL="postgresql://relay_backup:$PW@[::1/rg_relay" run bash "$HERE/setup-role.sh"; rc=$?
[ "$rc" = 2 ] && grep -q 'not a valid connection URL for libpq' "$T/last.out" && [ "$before" = "$(acl_state)|$(q "$A" "select rolcanlogin::text || rolpassword from pg_authid where rolname='relay_backup'")" ] \
  && pass "setup: a URL libpq rejects is refused before any change" || flunk "setup: malformed URL (rc=$rc)" "$(last)"
# The configured URL's password must be BACKUP_ROLE_PASSWORD exactly: a malformed escape (which setup's own
# rewritten verifier URL would hide) and a different password are both refused before any change.
# The second value always differs from PW in its last character (0 becomes 1, anything else becomes 0).
last_ch="${PW: -1}"; [ "$last_ch" = 0 ] && other="${PW%?}1" || other="${PW%?}0"
[ "$other" != "$PW" ] || flunk "setup: harness could not build a different password"
for bad in "%ZZ$PW" "$other"; do
  BACKUP_DATABASE_URL="${BACKUP_DATABASE_URL/:$PW@/:$bad@}" run bash "$HERE/setup-role.sh"; rc=$?
  [ "$rc" = 2 ] && grep -q 'exactly BACKUP_ROLE_PASSWORD' "$T/last.out" && grep -q 'SETUP RESULT: REFUSED' "$T/last.out" \
    && [ "$before" = "$(acl_state)|$(q "$A" "select rolcanlogin::text || rolpassword from pg_authid where rolname='relay_backup'")" ] \
    || { flunk "setup: URL password not matching BACKUP_ROLE_PASSWORD ($bad, rc=$rc)" "$(last)"; bad=fail; break; }
done
[ "$bad" = fail ] || pass "setup: a URL whose password is malformed or differs from BACKUP_ROLE_PASSWORD is refused before any change"

q "$A" 'drop owned by relay_backup' >/dev/null 2>&1; psql "$R" -XAtq -c 'drop owned by relay_backup' >/dev/null; q "$A" 'drop role relay_backup' >/dev/null
q "$R" 'grant insert on messages to public' >/dev/null
# A client holding the real backup credentials keeps trying to connect and write while setup runs against
# a database with a planted PUBLIC INSERT grant. It must never get in: the real password is installed only
# after verification passes, and here verification fails.
# The probe authenticates and then writes with an explicit seq, so a write fails only for lack of the
# planted table grant, never for lack of sequence privileges (setup grants SELECT only on sequences).
# Authentication is recorded separately from the write.
probe() { # probe <url>: prints AUTHENTICATED if it got in; tries one write
  psql "$1" -XAtq -c "select 'AUTHENTICATED'" -c "set default_transaction_read_only = off" \
    -c "insert into messages (seq, body) values (-(1000000 + floor(random() * 1e9))::bigint, '{\"intruder\": true}')" 2>&1
}
rm -f "$T/intruder.auth"
( for _ in $(seq 1 300); do
    probe "$BACKUP_DATABASE_URL" | grep -q AUTHENTICATED && echo in >> "$T/intruder.auth"
    sleep 0.03
  done ) & S=$!
run bash "$HERE/setup-role.sh"; rc=$?
kill $S 2>/dev/null; wait $S 2>/dev/null
auth=0; [ -f "$T/intruder.auth" ] && auth="$(wc -l < "$T/intruder.auth")"; rows="$(q "$R" "select count(*) from messages where body ? 'intruder'")"
[ "$rc" != 0 ] && [ "$(q "$A" "select rolcanlogin from pg_roles where rolname='relay_backup'")" = f ] && [ "$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")" = 0 ] \
  && grep -q 'no relay_backup session remains (confirmed' "$T/last.out" && [ "$(grep -c 'SETUP RESULT:' "$T/last.out")" = 1 ] && grep -q 'SETUP RESULT: LOCKED OUT' "$T/last.out" && [ "$auth" = 0 ] && [ "$rows" = 0 ] \
  && pass "setup: a client with the real credentials never gets in while the role is unverified (0 authentications, 0 writes); failed verification leaves LOGIN off and no session" \
  || flunk "setup: role usable before or after failed verification (rc=$rc, intruder authentications: $auth, intruder rows: $rows)" "$(last)"
# Positive control: had the role been admitted with the real password, the same probe would have got in
# and written under these grants.
q "$A" "alter role relay_backup login password '$PW'" >/dev/null
n0="$(q "$R" "select count(*) from messages where body ? 'intruder'")"; out="$(probe "$BACKUP_DATABASE_URL")"
grep -q AUTHENTICATED <<<"$out" && [ "$(q "$R" "select count(*) from messages where body ? 'intruder'")" = $((n0 + 1)) ] \
  && pass "setup: control: the same probe, admitted with the real password, authenticates and writes 1 row" || flunk "setup: intruder probe cannot detect admission" "$out"
q "$A" 'alter role relay_backup nologin' >/dev/null; q "$R" "delete from messages where body ? 'intruder'" >/dev/null
q "$R" 'revoke insert on messages from public' >/dev/null
run bash "$HERE/setup-role.sh" && pass "setup: re-run after the fix restores the role" || flunk "setup: re-run after fix" "$(last)"

# Interrupted after the transaction committed (during verification), and signalled again repeatedly while
# cleaning up: the exit trap must still lock it out, and cleanup must not be cut short.
real_pw_works() { # LOGIN switched on only for the probe: does the real password authenticate?
  q "$A" 'alter role relay_backup login' >/dev/null
  local r=1; psql "$BACKUP_DATABASE_URL" -XAtqc 'select 1' >/dev/null 2>&1 && r=0
  q "$A" 'alter role relay_backup nologin' >/dev/null; return $r
}
bash "$HERE/setup-role.sh" > "$T/term.out" 2>&1 & S=$!
seen=0; for _ in $(seq 1 600); do grep -q 'created or updated' "$T/term.out" && { seen=1; break; }; sleep 0.05; done
killed=0; kill -TERM $S && killed=1
for _ in $(seq 1 100); do kill -0 $S 2>/dev/null || break; kill -TERM $S 2>/dev/null; sleep 0.1; done
rc=0; wait $S || rc=$?
cp "$T/term.out" "$T/last.out"
# The stop must come from the signal (exit 130 at a checkpoint), not from verification failing on its own.
[ "$seen" = 1 ] && [ "$killed" = 1 ] && [ "$rc" = 130 ] && grep -q 'stopping: a signal was received' "$T/last.out" && ! grep -q 'verification FAILED' "$T/last.out" && [ "$(q "$A" "select rolcanlogin from pg_roles where rolname='relay_backup'")" = f ] && [ "$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")" = 0 ] \
  && grep -q 'SETUP RESULT: LOCKED OUT' "$T/last.out" && [ "$(grep -c 'SETUP RESULT:' "$T/last.out")" = 1 ] && ! real_pw_works \
  && pass "setup: SIGTERM after the transaction committed, repeated during cleanup, leaves LOGIN off, no session, and the real password not installed (checked live)" \
  || flunk "setup: interrupted setup (marker seen=$seen, signalled=$killed, rc=$rc)" "$(last)"
run bash "$HERE/setup-role.sh" || flunk "setup: re-run after interruption" "$(last)"

# Signal storm: TERM every 50 ms, starting at a different point of each run (configuration checks, lockout,
# pre-audit, transaction, verification, password install, exit handler). Whatever the timing, every run
# must end with exactly one SETUP RESULT line, and the database must match it: VERIFIED leaves the role
# usable with the real password; anything else leaves LOGIN off and no session.
storm_bad=""; rm -f "$T/storm.summary"
# Spread the start points over a clean run's duration, with extra points at its very end (password install
# and the exit handler).
t0=$(date +%s%N); run bash "$HERE/setup-role.sh" || flunk "setup: timing run" "$(last)"; D=$(( ($(date +%s%N) - t0) / 1000000 ))
delays="$(awk -v d="$D" 'BEGIN { for (f = 0.05; f < 1; f += 0.1) printf "%.3f ", d * f / 1000; for (m = 400; m >= 0; m -= 40) printf "%.3f ", (d - m) / 1000 }')"
# Everything a REFUSED run must leave unchanged: ACLs, LOGIN, the password hash, sessions.
# Fails (status 1, no output) if any query fails or returns nothing, so a failed read can never compare
# equal to another failed read.
role_state() {
  local acl login sess
  acl="$(acl_state)" && [ "$(wc -l <<<"$acl")" = 2 ] || return 1
  login="$(q "$A" "select rolcanlogin::text || ':' || coalesce(rolpassword, '') from pg_authid where rolname='relay_backup'")" && [ -n "$login" ] || return 1
  sess="$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")" && [[ "$sess" =~ ^[0-9]+$ ]] || return 1
  printf '%s|%s|%s' "$acl" "$login" "$sess"
}
if ! role_state >/dev/null; then
  flunk "setup: harness cannot read the role state before the storm (storm not run)"
else
  for delay in $delays; do
    before_state="$(role_state)" || before_state="UNREADABLE-before"
    bash "$HERE/setup-role.sh" > "$T/storm.out" 2>&1 & S=$!
    sleep "$delay"
    for _ in $(seq 1 400); do kill -TERM $S 2>/dev/null || break; sleep 0.05; done
    wait $S 2>/dev/null
    n="$(grep -c 'SETUP RESULT:' "$T/storm.out")"; res="$(grep -o 'SETUP RESULT: [A-Z ]*' "$T/storm.out" | head -1)"
    login="$(q "$A" "select rolcanlogin from pg_roles where rolname='relay_backup'")"; sess="$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")"
    case "$res" in
      "SETUP RESULT: VERIFIED") ok=0; [ "$login" = t ] && psql "$BACKUP_DATABASE_URL" -XAtqc 'select 1' >/dev/null 2>&1 && ok=1 ;;
      "SETUP RESULT: LOCKED OUT"*) ok=0; [ "$login" != t ] && [ "$sess" = 0 ] && ok=1 ;;
      "SETUP RESULT: REFUSED"*) ok=0; after_state="$(role_state)" || after_state="UNREADABLE-after"
         [ "$before_state" != "UNREADABLE-before" ] && [ "$after_state" = "$before_state" ] && ok=1 ;;   # refused before any change: everything unchanged
      *) ok=0 ;;
    esac
    [ "$n" = 1 ] && [ "$ok" = 1 ] || storm_bad="$storm_bad delay=$delay results=$n '$res' login=$login sessions=$sess;"
    echo "$delay ${res#SETUP RESULT: }" >> "$T/storm.summary"
  done
  [ -z "$storm_bad" ] && pass "setup: signal storm at $(wc -l < "$T/storm.summary") points across a ${D} ms run: always exactly one SETUP RESULT, and the role's state matches it ($(cut -d' ' -f2 "$T/storm.summary" | sort | uniq -c | awk '{printf "%s %s; ", $1, $2}'))" \
    || flunk "setup: signal storm:$storm_bad" "$(cat "$T/storm.out")"
fi
run bash "$HERE/setup-role.sh" || flunk "setup: re-run after the signal storm" "$(last)"

# Two sessions: an uncommitted GRANT is in flight when setup starts. Setup must wait for it (catalog
# locks), then read and revoke the same committed state, so its printed reversal matches what it removed.
psql "$O" -XAtq -c 'begin' -c 'grant connect on database rg_other to public' -c 'select pg_sleep(4)' -c 'commit' >/dev/null 2>&1 & B=$!
sleep 1
t0=$(date +%s); run bash "$HERE/setup-role.sh"; rc=$?; took=$(( $(date +%s) - t0 )); wait $B
REV2="$(sed -n 's/.*REVERSAL //p' "$T/last.out")"
if [ "$rc" = 0 ] && [ "$took" -ge 2 ] && grep -qx 'grant connect on database rg_other to public;' <<<"$REV2" \
   && [ "$(q "$O" "select has_database_privilege('public', 'rg_other', 'CONNECT')")" = f ]; then
  psql "$R" -XAtq -v ON_ERROR_STOP=1 -c "$(grep 'rg_other' <<<"$REV2")" >/dev/null
  [ "$(q "$O" "select has_database_privilege('public', 'rg_other', 'CONNECT')")" = t ] \
    && pass "setup: waits for a concurrent grant (${took}s, $(grep -c 'retrying' "$T/last.out") retries), then its reversal matches exactly what it revoked" || flunk "setup: concurrent reversal did not restore the grant"
else flunk "setup: concurrent grant (rc=$rc took=${took}s)" "$(last)"; fi
run bash "$HERE/setup-role.sh" || flunk "setup: re-applying after the concurrency case" "$(last)"

# ======================= backup =======================
rm -f "$T/hc.log"
( for i in $(seq 1 200); do q "$R" "insert into events (project_id, payload) values ('p1', '{}')" >/dev/null 2>&1; done ) & W=$!
if run bash "$HERE/backup.sh"; then pass "backup: succeeds during 200 concurrent inserts"; else flunk "backup: positive run" "$(last)"; fi; wait $W
B1="$(ls "$T"/r2/nightly/ | head -1)"
grep -q '/start' "$T/hc.log" && grep -q 'nightly/' "$T/hc.log" && ! grep -q '/fail' "$T/hc.log" && pass "backup: start and success pinged" || flunk "backup: pings" "$(cat "$T/hc.log" 2>/dev/null)"
[ -s "$T/r2/status/latest-nightly.json" ] && pass "backup: status written outside the locked prefixes" || flunk "backup: no status file"

seqname="$(q "$R" "select pg_get_serial_sequence('messages','seq')")"
q "$R" "select setval('$seqname', (select max(seq) from messages), false)" >/dev/null
rm -f "$T/hc.log"; run bash "$HERE/backup.sh" && flunk "backup: is_called=false at max(seq) must fail" "$(last)" || { grep -q 'sequence invariant broken at the source' "$T/last.out" && grep -q '/fail' "$T/hc.log" && pass "backup: next value == max (is_called=false) fails, with /fail" || flunk "backup: wrong reason" "$(last)"; }
q "$R" "select setval('$seqname', (select max(seq) from messages), true)" >/dev/null
q "$R" "alter sequence $seqname cache 10" >/dev/null
run bash "$HERE/backup.sh" && flunk "backup: CACHE > 1 must fail" "$(last)" || { grep -q 'cache=10' "$T/last.out" && pass "backup: sequence with CACHE > 1 refused as unsupported" || flunk "backup: cache wrong reason" "$(last)"; }
q "$R" "alter sequence $seqname cache 1" >/dev/null
q "$R" 'create sequence public.loose' >/dev/null; q "$R" 'grant select on sequence public.loose to relay_backup' >/dev/null
run bash "$HERE/backup.sh" && flunk "backup: unowned sequence must fail" "$(last)" || { grep -q 'not owned by a column' "$T/last.out" && pass "backup: unowned sequence refused as unsupported" || flunk "backup: wrong reason" "$(last)"; }
q "$R" 'drop sequence public.loose' >/dev/null

rm -f "$T/hc.log"
BACKUP_TEST_PAUSE_AFTER_SNAPSHOT=6 bash "$HERE/backup.sh" > "$T/kill.log" 2>&1 & P=$!
for _ in $(seq 1 50); do [ "$(q "$A" "select count(*) from pg_stat_activity where application_name='relay-backup-snapshot'")" = 1 ] && break; sleep 0.2; done
q "$A" "select pg_terminate_backend(pid) from pg_stat_activity where application_name='relay-backup-snapshot'" >/dev/null
start=$(date +%s); rc=0; wait $P || rc=$?; took=$(( $(date +%s) - start ))
sleep 1
orphans="$(q "$A" "select count(*) from pg_stat_activity where usename='relay_backup'")"
waiters="$(grep -l 'hold' /proc/[0-9]*/cmdline 2>/dev/null | xargs -r grep -la 'cat' 2>/dev/null | wc -l)"
[ "$rc" != 0 ] && [ "$took" -le 30 ] && [ "$orphans" = 0 ] && [ "$waiters" = 0 ] && grep -q '/fail' "$T/hc.log" \
  && pass "backup: killed snapshot holder fails in ${took}s, /fail sent, no orphaned session or process" || flunk "backup: killed holder (rc=$rc took=${took}s sessions=$orphans waiters=$waiters)" "$(cat "$T/kill.log")"

rm -f "$T/hc.log"
TMPDIR=/nonexistent/x run bash "$HERE/backup.sh" && flunk "backup: init failure must fail" || { grep -q '/fail' "$T/hc.log" && pass "backup: failure before database access still sends /fail" || flunk "backup: init failure sent no /fail" "$(last)"; }
rm -f "$T/hc.log"
BACKUP_SIGNING_KEY="$(base64 -w0 "$T/impostor")" run bash "$HERE/backup.sh" && flunk "backup: wrong signing key must refuse" || { grep -q 'does not produce signatures that verify' "$T/last.out" && grep -q '/fail' "$T/hc.log" && pass "backup: signing key not matching the pinned key is refused, with /fail" || flunk "backup: wrong reason" "$(last)"; }

# ======================= restore =======================
if restore_with "nightly/$B1" drill "$T/r2/nightly/$B1"; then
  [ "$(q "$TG" 'select count(*) from agent_credentials') $(q "$TG" 'select count(*) from oauth_access_tokens') $(q "$TG" 'select count(*) from oauth_grants')" = "0 0 0" ] \
    && [ "$(q "$TG" 'select count(*) from drill_meta.verified')" = 1 ] && [ -z "$(ls "$T/r2/drill/")" ] \
    && pass "restore: drill verified, credentials never committed, marker set, upload removed" || flunk "restore: drill state" "$(last)"
else flunk "restore: positive drill" "$(last)"; fi
if [ -n "${SMOKE_CMD:-}" ]; then
  q "$TG" "insert into oauth_grants values ('gx', 'a1', 'c1'); insert into oauth_access_tokens values ('hx', 'gx')" >/dev/null
  TARGET_DATABASE_URL="$TG" run bash -c "$SMOKE_CMD"; rc=$?
  [ "$rc" = 2 ] && grep -q 'credential rows already present in oauth_' "$T/last.out" && pass "smoke: refuses with an OAuth credential left (agent_credentials empty)" || flunk "smoke: OAuth credential" "$(last)"
  q "$TG" "delete from oauth_access_tokens; delete from oauth_grants where grant_id='gx'" >/dev/null
  q "$TG" "insert into agents (agent_id) values ('drill-smoke') on conflict do nothing; insert into agent_credentials (agent_id, token_hash, label) values ('drill-smoke', 'planted', 'restore drill')" >/dev/null
  TARGET_DATABASE_URL="$TG" run bash -c "$SMOKE_CMD"; rc=$?
  [ "$rc" = 2 ] && grep -q 'credential rows already present in agent_credentials' "$T/last.out" && pass "smoke: refuses a pre-existing credential even under its own drill-smoke name" || flunk "smoke: own-name credential" "$(last)"
  q "$TG" "delete from agent_credentials" >/dev/null
  TARGET_DATABASE_URL="$TG" run bash -c "$SMOKE_CMD"; rc=$?
  [ "$rc" != 2 ] && pass "smoke: passes its preconditions on a verified, scrubbed drill (exit $rc)" || flunk "smoke: refused a clean drill" "$(last)"
else echo "TEST skip smoke cases (SMOKE_CMD not set)"; fi

if restore_with "nightly/$B1" recovery "$T/r2/nightly/$B1"; then
  [ "$(q "$TG" 'select count(*) from agent_credentials')" = 20 ] && grep -q 'DO NOT reopen access' "$T/last.out" && pass "restore: recovery keeps credentials and blocks reopening" || flunk "restore: recovery state" "$(last)"
else flunk "restore: positive recovery" "$(last)"; fi

unpack "$T/r2/nightly/$B1"; resign "$T/impostor"
restore_with "nightly/$B1" drill "$T/x" raw && flunk "restore: archive signed by another key must be refused" "$(last)" || { grep -q 'signature is missing or invalid' "$T/last.out" && [ "$(objects)" = 0 ] && pass "restore: forged archive (correct one-time key, wrong signer) refused; target untouched" || flunk "restore: forged archive" "$(last)"; }
unpack "$T/r2/nightly/$B1"; rm -f "$T/x/manifest.json.sig"; : > "$T/x/manifest.json.sig"
restore_with "nightly/$B1" drill "$T/x" raw && flunk "restore: unsigned archive must be refused" "$(last)" || { [ "$(objects)" = 0 ] && pass "restore: unsigned archive refused; target untouched" || flunk "restore: unsigned" "$(last)"; }
unpack "$T/r2/nightly/$B1"; jq '.counts.agents += 1' "$T/x/manifest.json" > "$T/x/m" && mv "$T/x/m" "$T/x/manifest.json"
restore_with "nightly/$B1" drill "$T/x" raw && flunk "restore: edited manifest must be refused" "$(last)" || { grep -q 'signature is missing or invalid' "$T/last.out" && pass "restore: manifest edited after signing refused" || flunk "restore: edited manifest" "$(last)"; }

sleep 1; run bash "$HERE/backup.sh" || flunk "backup: second run" "$(last)"
B2="$(ls "$T"/r2/nightly/ | grep -vxF "$B1" | head -1)"
restore_with "nightly/$B1" drill "$T/r2/nightly/$B2" && flunk "restore: a different genuine backup must be refused" "$(last)" || { grep -q 'not the selected' "$T/last.out" && [ "$(objects)" = 0 ] && pass "restore: genuine but unselected backup (replay) refused" || flunk "restore: replay" "$(last)"; }

unpack "$T/r2/nightly/$B1"; jq '.counts.events += 1' "$T/x/manifest.json" > "$T/x/m" && mv "$T/x/m" "$T/x/manifest.json"; rm -f "$T/x/manifest.json.sig"; resign "$T/sign"
restore_with "nightly/$B1" drill "$T/x" raw && flunk "restore: post-restore verification failure must fail" "$(last)" || {
  [ "$(q "$TG" 'select count(*) from agent_credentials')" = 0 ] && [ "$(q "$TG" "select to_regclass('drill_meta.verified') is null")" = t ] && grep -q 'DRILL TARGET IS NOT VALID' "$T/last.out" \
    && pass "restore: verification failure after restore leaves no credentials and no drill marker" || flunk "restore: failed verification state" "$(last)"
  if [ -n "${SMOKE_CMD:-}" ]; then TARGET_DATABASE_URL="$TG" run bash -c "$SMOKE_CMD"; rc=$?
    [ "$rc" = 2 ] && grep -q 'not marked as a verified drill' "$T/last.out" && pass "smoke: refuses a drill whose verification failed" || flunk "smoke: started on a failed drill" "$(last)"; fi; }
unpack "$T/r2/nightly/$B1"; jq '.counts.agent_credentials += 1' "$T/x/manifest.json" > "$T/x/m" && mv "$T/x/m" "$T/x/manifest.json"; rm -f "$T/x/manifest.json.sig"; resign "$T/sign"
restore_with "nightly/$B1" drill "$T/x" raw && flunk "restore: credential count mismatch must fail" "$(last)" || { [ "$(objects)" = 0 ] && pass "restore: failure inside the restore transaction rolls back everything (no credentials committed)" || flunk "restore: partial state after in-transaction failure" "$(last)"; }

fresh_target; q "$TG" 'create function public.f() returns int language sql as $$ select 1 $$' >/dev/null
TARGET_DATABASE_URL="$TG" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$B1" RESTORE_WAIT_MIN=1 run bash "$HERE/restore.sh" && flunk "restore: target with a function must be refused" || { grep -q 'not empty' "$T/last.out" && pass "restore: target holding only a function is not empty" || flunk "restore: empty check" "$(last)"; }
fresh_target; q "$TG" 'create collation public.c_only (locale = '"'"'C'"'"')' >/dev/null
TARGET_DATABASE_URL="$TG" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$B1" RESTORE_WAIT_MIN=1 run bash "$HERE/restore.sh" && flunk "restore: target with a collation must be refused" || { grep -q 'not empty' "$T/last.out" && pass "restore: target holding only a collation is not empty" || flunk "restore: empty check (collation)" "$(last)"; }
late_object() { q "$TG" "create collation public.late (locale = 'C')" >/dev/null; }
BEFORE_UPLOAD=late_object restore_with "nightly/$B1" drill "$T/r2/nightly/$B1" \
  && flunk "restore: an object created during the handoff wait must abort the restore" "$(last)" || {
  grep -q 'no longer empty' "$T/last.out" && [ "$(q "$TG" "select count(*) from pg_class where relname = 'agents'")" = 0 ] \
    && pass "restore: object created during the handoff wait aborts the restore transaction (nothing restored)" || flunk "restore: late object" "$(last)"; }
fresh_target; q "$TG" "create subscription rg_sub connection 'dbname=rg_nowhere' publication rg_pub with (connect = false)" >/dev/null 2>&1; q "$TG" 'alter subscription rg_sub set (slot_name = none)' >/dev/null 2>&1
if [ "$(q "$TG" "select count(*) from pg_subscription where subname = 'rg_sub'")" = 1 ]; then
  TARGET_DATABASE_URL="$TG" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$B1" RESTORE_WAIT_MIN=1 run bash "$HERE/restore.sh" && flunk "restore: target with a subscription must be refused" || { grep -q 'not empty' "$T/last.out" && pass "restore: target holding only a (disabled) subscription is not empty" || flunk "restore: empty check (subscription)" "$(last)"; }
  q "$TG" 'drop subscription rg_sub' >/dev/null
else flunk "restore: could not create the test subscription"; fi
fresh_target; q "$TG" 'select lo_create(0)' >/dev/null
TARGET_DATABASE_URL="$TG" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$B1" RESTORE_WAIT_MIN=1 run bash "$HERE/restore.sh" && flunk "restore: target with a large object must be refused" || { grep -q 'not empty' "$T/last.out" && pass "restore: target holding only a large object is not empty" || flunk "restore: empty check (lo)" "$(last)"; }

# ======================= schema normalization =======================
fresh_target; pg_dump "$R" --schema-only | psql "$TG" -XAtq >/dev/null 2>&1
q "$TG" "create or replace function public.boilerplate_lookalike() returns text language plpgsql as \$\$
begin
-- this comment is inside a body
SET x = 2;
  return 'ok';
end \$\$" >/dev/null
( source "$HERE/lib.sh"; [ "$(schema_text "$R")" != "$(schema_text "$TG")" ] ) && pass "schema: a change on a SET-like line inside a function body is detected" || flunk "schema: body change hidden by normalization"
fresh_target; pg_dump "$R" --schema-only | psql "$TG" -XAtq >/dev/null 2>&1
q "$TG" "create or replace function public.nested_tag() returns void language plpgsql as \$function\$
begin
  perform '\$other\$';
SET search_path = pg_catalog;
end \$function\$" >/dev/null
( source "$HERE/lib.sh"; [ "$(schema_text "$R")" != "$(schema_text "$TG")" ] ) && pass "schema: a different \$tag\$ inside a body cannot hide a later change, with a quoted \$function\$ earlier in the dump" || flunk "schema: nested-tag change hidden"
fresh_target; pg_dump "$R" --schema-only | psql "$TG" -XAtq >/dev/null 2>&1
q "$TG" "comment on table agents is 'line one
SET x = 2;
end'" >/dev/null
( source "$HERE/lib.sh"; [ "$(schema_text "$R")" != "$(schema_text "$TG")" ] ) && pass "schema: a SET-like line inside a multi-line string literal is compared, not dropped" || flunk "schema: string-literal change hidden"

mkdir -p "$T/stub" && printf '#!/bin/sh\ncat "$STUB_DUMP"\n' > "$T/stub/pg_dump" && chmod +x "$T/stub/pg_dump"
printf '%s\n' 'CREATE TABLE public.a$b$ (x integer);' 'SET search_path = public;' > "$T/ident.sql"
( source "$HERE/lib.sh"; PATH="$T/stub:$PATH" STUB_DUMP="$T/ident.sql" schema_text x | grep -q '^SET' ) \
  && flunk "schema: an identifier like a\$b\$ opened a body" || pass "schema: an identifier like a\$b\$ is not a dollar-quote delimiter"

# ======================= R2 upload contract (signed PUT path, stubbed curl) =======================
# The real-R2 behaviour is verified against R2 itself (see RUNBOOK); this pins the status mapping and
# that credentials never reach curl's argument list.
mkdir -p "$T/fakecurl"
cat > "$T/fakecurl/curl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_DIR/argv"; cat >> "$FAKE_DIR/stdin"
printf '%s' "$FAKE_CODE"; [ "$FAKE_CODE" = 000 ] && exit 28; exit 0
STUB
chmod +x "$T/fakecurl/curl"
contract() { # contract <http code>: prints r2_put_new's return code
  FAKE_DIR="$T/fakecurl" FAKE_CODE="$1" PATH="$T/fakecurl:$PATH" R2_ROOT=r2:fs-relay-backups R2_ENDPOINT=https://acct.r2.invalid \
    R2_ACCESS_KEY_ID=KEYIDsecretish R2_SECRET_ACCESS_KEY=SECRETvalue123 \
    bash -c 'source "'"$HERE"'/lib.sh"; set +e; echo x > "'"$T"'/up"; r2_put_new "'"$T"'/up" nightly/x.tar.age; echo "$?:$R2_LAST_STATUS"'
}
rm -f "$T/fakecurl/argv" "$T/fakecurl/stdin"
got="$(for c in 200 412 409 000 500 501 200200 '200 extra'; do contract "$c"; done | tr '\n' ' ')"
[ "$got" = "0:200 1:412 1:409 2:000 2:500 2:501 2:000 2:000 " ] && pass "upload: 200 created, 412/409 refused as existing, no response or any other status reported as uncertain ($got)" \
  || flunk "upload: status mapping ($got)"
! grep -qE 'KEYIDsecretish|SECRETvalue123' "$T/fakecurl/argv" && grep -q 'If-None-Match: \*' "$T/fakecurl/argv" && grep -q 'user = "KEYIDsecretish:SECRETvalue123"' "$T/fakecurl/stdin" \
  && ! grep -qv '^-q ' "$T/fakecurl/argv" \
  && pass "upload: credentials reach curl only through its config on stdin, never its arguments; -q is always curl's first argument (no default config); create-only header sent" \
  || flunk "upload: credential handling" "$(sed 's/^/error argv: /' "$T/fakecurl/argv" | head -2)"
got="$(FAKE_DIR="$T/fakecurl" FAKE_CODE=200 PATH="$T/fakecurl:$PATH" R2_ROOT=r2:fs-relay-backups bash -c 'source "'"$HERE"'/lib.sh"; set +e; r2_put_new /dev/null "bad key"; echo "$?:$R2_LAST_STATUS"')"
[ "$got" = "2:bad-key" ] && pass "upload: a key outside [A-Za-z0-9._/-] is refused before any request" || flunk "upload: bad key ($got)"
# The local-directory seam used by the suites keeps the same contract.
rm -rf "$T/seam"; mkdir -p "$T/seam"; echo a > "$T/sa"
got="$(R2_ROOT="$T/seam" bash -c 'source "'"$HERE"'/lib.sh"; set +e; r2_put_new "'"$T"'/sa" nightly/k; a=$?; r2_put_new "'"$T"'/sa" nightly/k; echo "$a:$?"')"
[ "$got" = "0:1" ] && pass "upload: the local-directory seam is create-only too" || flunk "upload: local seam ($got)"
# Concurrent writers to one key in the seam: exactly one succeeds, and the key holds that writer's content.
rm -rf "$T/seam2"; mkdir -p "$T/seam2/out"
for i in $(seq 1 20); do echo "writer $i" > "$T/seam2/in$i"; done
for i in $(seq 1 20); do
  ( R2_ROOT="$T/seam2" bash -c 'source "'"$HERE"'/lib.sh"; set +e; r2_put_new "'"$T"'/seam2/in'"$i"'" nightly/race; echo $?' > "$T/seam2/out/$i" ) &
done; wait
wins="$(grep -lx 0 "$T"/seam2/out/* | wc -l)"; winner="$(grep -lx 0 "$T"/seam2/out/* | head -1 | xargs -r basename)"
[ "$wins" = 1 ] && [ "$(cat "$T/seam2/nightly/race")" = "writer $winner" ] && [ "$(grep -lx 1 "$T"/seam2/out/* | wc -l)" = 19 ] \
  && pass "upload: 20 concurrent writers to one key in the seam: exactly one created it, 19 refused, content is the winner's" \
  || flunk "upload: seam race (wins=$wins)"
# Seam failure classification: a missing source is uncertain (not "exists") and creates nothing; any
# existing destination, including a symlink to a device, is "exists" and is not written through.
rm -rf "$T/seam3"; mkdir -p "$T/seam3/nightly"; ln -s /dev/null "$T/seam3/nightly/dev"; echo old > "$T/seam3/nightly/reg"; echo new > "$T/seam3/src"
got="$(R2_ROOT="$T/seam3" bash -c 'source "'"$HERE"'/lib.sh"; set +e
  r2_put_new "'"$T"'/seam3/missing" nightly/m; echo -n "$?:$R2_LAST_STATUS "
  r2_put_new "'"$T"'/seam3/src" nightly/dev; echo -n "$?:$R2_LAST_STATUS "
  r2_put_new "'"$T"'/seam3/src" nightly/reg; echo "$?:$R2_LAST_STATUS"')"
[ "$got" = "2:000 1:412 1:412" ] && [ ! -e "$T/seam3/nightly/m" ] && [ "$(cat "$T/seam3/nightly/reg")" = old ] && [ -L "$T/seam3/nightly/dev" ] \
  && pass "upload: seam classifies a missing source as uncertain (nothing created) and any existing destination, symlink or file, as exists ($got)" \
  || flunk "upload: seam failure classification ($got)"
# A symlink swapped in at the destination after the existence check (simulated by planting it just before
# the write, via a dd wrapper) is never written through: the seam reports "exists" and the target is unchanged.
# The seam keeps no staging path, so there is nothing else to swap.
rm -rf "$T/seam4"; mkdir -p "$T/seam4/nightly"; echo victim > "$T/seam4/victim"; echo new > "$T/seam4/src"
got="$(R2_ROOT="$T/seam4" bash -c 'source "'"$HERE"'/lib.sh"; set +e
  dd() { ln -s "'"$T"'/seam4/victim" "'"$T"'/seam4/nightly/swap"; command dd "$@"; }
  r2_put_new "'"$T"'/seam4/src" nightly/swap; echo "$?:$R2_LAST_STATUS"')"
[ "$got" = "1:412" ] && [ "$(cat "$T/seam4/victim")" = victim ] && [ "$(ls -A "$T/seam4")" = "$(printf 'nightly\nsrc\nvictim')" ] \
  && pass "upload: a symlink swapped in at the seam destination before the write is not written through ($got, target unchanged, no staging path)" \
  || flunk "upload: seam symlink swap ($got, victim: $(cat "$T/seam4/victim"))"

# Error text in the path is not the error: a seam directory whose name contains ": File exists", with an open
# that fails for another reason (a file name too long, which fails as root too) and no destination, is uncertain.
rm -rf "$T/seam5"; mkdir -p "$T/seam5/a: File exists/nightly"; echo new > "$T/seam5/src"
long="$(printf 'x%.0s' $(seq 1 300))"
got="$(R2_ROOT="$T/seam5/a: File exists" bash -c 'source "'"$HERE"'/lib.sh"; set +e
  r2_put_new "'"$T"'/seam5/src" "nightly/'"$long"'"; echo "$?:$R2_LAST_STATUS"')"
[ "$got" = "2:000" ] && [ -z "$(ls -A "$T/seam5/a: File exists/nightly")" ] \
  && pass "upload: seam does not read \"File exists\" from the path; another open failure with no destination is uncertain ($got)" \
  || flunk "upload: seam error matching ($got)"

echo "TEST SUMMARY $okn ok, $badn failed"
for d in rg_relay rg_other rg_target; do q "$A" "drop database if exists $d with (force)" >/dev/null; done
for d in $(q "$A" "select datname from pg_database where datallowconn"); do psql "$(url "$d")" -XAtq -c 'drop owned by relay_backup' >/dev/null 2>&1; done
q "$A" 'drop role if exists relay_backup' >/dev/null 2>&1
[ "$badn" = 0 ]
