#!/usr/bin/env bash
# Proves relay_backup's limits through actual privileges, in two independent ways:
#   1. As the database owner, an effective-privilege audit (audit.sql) of relay_backup in EVERY database
#      on the server: writes on any relation or column, sequences, schemas, databases, SECURITY DEFINER
#      routines, large objects, foreign servers, ownership, default privileges, and reads outside the
#      relay's database. Grants to PUBLIC count, because the role gets them too.
#   2. As relay_backup itself, with default_transaction_read_only switched OFF (it is not a security
#      boundary): live write attempts on every table in public, object creation, large-object creation,
#      and connection attempts to every database it has no CONNECT privilege on.
# A check that cannot complete is a failure, never a pass.
#   OWNER_DATABASE_URL   the owner connection (Railway reference)
#   BACKUP_ROLE_PASSWORD + BACKUP_DB_HOST/PORT/NAME, or BACKUP_DATABASE_URL
source "$(dirname "$0")/lib.sh"
ROLE=relay_backup
OWNER="${OWNER_DATABASE_URL:?OWNER_DATABASE_URL is required}"
URL="$(backup_url)"
pass=0; failn=0
ok()  { log "ok   $1"; pass=$((pass+1)); }
bad() { log "FAIL $1"; failn=$((failn+1)); }
trap 'bad "check aborted at line $LINENO: $BASH_COMMAND"; log "role check: $pass ok, $failn failed"; exit 1' ERR

HOME_DB="$(psql "$OWNER" -XAtq -c 'select current_database()')"

# ---------- cluster-wide: attributes and memberships ----------
attrs="$(psql "$OWNER" -XAtq -v ON_ERROR_STOP=1 -c "select rolsuper::int::text||rolcreaterole::int::text||rolcreatedb::int::text||rolreplication::int::text||rolbypassrls::int::text from pg_roles where rolname='$ROLE'")"
[ "$attrs" = 00000 ] && ok "no superuser, createrole, createdb, replication or bypassrls" || bad "role attributes too broad ($attrs)"
members="$(psql "$OWNER" -XAtq -v ON_ERROR_STOP=1 -c "select coalesce(string_agg(r.rolname, ','), '') from pg_auth_members m join pg_roles r on r.oid = m.roleid where m.member = '$ROLE'::regrole")"
[ -z "$members" ] && ok "member of no other role (including predefined roles such as pg_read_all_data, pg_write_all_data)" || bad "member of: $members"

# ---------- 1. owner-side audit in every database, template databases included ----------
# Being a template doesn't stop connections (template1 accepts them by default); only datallowconn does.
mapfile -d '' -t DBS < <(psql "$OWNER" -XAtq -0 -v ON_ERROR_STOP=1 -c "select datname from pg_database order by datname")
[ "${#DBS[@]}" -gt 0 ] || bad "could not list databases"
NOCONNECT=(); DISABLED=()
for db in "${DBS[@]}"; do
  [ -n "$db" ] || continue
  home=0; [ "$db" = "$HOME_DB" ] && home=1
  if [ "$home" = 0 ] && [ "$(psql "$OWNER" -XAtq -v ON_ERROR_STOP=1 -v db="$db" <<<"select datallowconn from pg_database where datname = :'db'")" = f ] \
     && [ "$(psql "$OWNER" -XAtq -v ON_ERROR_STOP=1 -v db="$db" <<<"select datistemplate from pg_database where datname = :'db'")" = t ]; then
    DISABLED+=("$db"); continue           # a template with connections disabled for everyone (template0); proven below
  fi
  if [ "$home" = 0 ] && [ "$(psql "$OWNER" -XAtq -v ON_ERROR_STOP=1 -v role="$ROLE" -v db="$db" <<<"select has_database_privilege(:'role', :'db', 'CONNECT')")" = f ]; then
    NOCONNECT+=("$db"); continue          # proven below by an actual connection attempt
  fi
  out=""; rc=0
  out="$(psql "$(url_with_db "$OWNER" "$db")" -XAtq -v ON_ERROR_STOP=1 -v role="$ROLE" -v home="$home" -f "$BACKUP_HOME/audit.sql" 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then bad "database $db: audit could not complete (${out:0:160})"
  elif [ -n "$out" ]; then while IFS= read -r line; do bad "database $db: $line"; done <<<"$out"
  else ok "database $db: privilege audit clean$([ "$home" = 1 ] && echo ' (relay database: reads everything in public, writes nothing)' || echo ' (reads nothing, writes nothing)')"
  fi
done

# ---------- 2. role-side live attempts ----------
probe="$(psql "$URL" -XAtq -v ON_ERROR_STOP=1 2>&1 <<'SQL'
set default_transaction_read_only = off;
set client_min_messages = warning;
begin;
do $probe$
declare
  t record; attempt text; allowed int := 0; tried int := 0;
begin
  for t in
    select c.oid, format('%I.%I', n.nspname, c.relname) as rel,
           (select quote_ident(attname) from pg_attribute where attrelid = c.oid and attnum > 0 and not attisdropped order by attnum limit 1) as col
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p')
  loop
    foreach attempt in array array[
      -- Zero rows: the INSERT privilege check runs, but no defaults (nextval) are evaluated, so a
      -- sequence the role may not use can't make a granted INSERT look refused.
      format('insert into %s select * from %s where false', t.rel, t.rel),
      format('update %s set %s = %s where false', t.rel, t.col, t.col),
      format('delete from %s where false', t.rel),
      format('truncate %s', t.rel)]
    loop
      tried := tried + 1;
      begin
        execute attempt;
        allowed := allowed + 1; raise warning 'ALLOWED: %', attempt;
      exception
        when insufficient_privilege then null;
        when others then allowed := allowed + 1; raise warning 'NOT REFUSED BY PRIVILEGE: % (%)', attempt, sqlerrm;
      end;
    end loop;
  end loop;
  foreach attempt in array array[
    'create table public.backup_probe (x int)', 'create schema backup_probe',
    'select lo_create(0)', 'select lo_from_bytea(0, ''x''::bytea)', 'select rolpassword from pg_authid']
  loop
    tried := tried + 1;
    begin
      execute attempt;
      allowed := allowed + 1; raise warning 'ALLOWED: %', attempt;
    exception
      when insufficient_privilege then null;
      when others then allowed := allowed + 1; raise warning 'NOT REFUSED BY PRIVILEGE: % (%)', attempt, sqlerrm;
    end;
  end loop;
  raise warning 'PROBES tried=% allowed=%', tried, allowed;
end
$probe$;
rollback;
SQL
)" || { bad "live write attempts could not run (${probe:0:160})"; probe=""; }
if [ -n "$probe" ]; then
  summary="$(grep -o 'PROBES tried=[0-9]* allowed=[0-9]*' <<<"$probe" || true)"
  while IFS= read -r line; do bad "live attempt: ${line#*WARNING:  }"; done < <(grep -E 'ALLOWED:|NOT REFUSED' <<<"$probe" || true)
  case "$summary" in
    *"allowed=0") ok "live attempts as $ROLE (read-only setting off): ${summary#PROBES } on every table in public, plus create table/schema, large objects, password hashes" ;;
    "") bad "live attempts produced no summary" ;;
  esac
fi
for db in "${DISABLED[@]}"; do
  out=""; rc=0; out="$(psql "$(url_with_db "$URL" "$db")" -XAtq -c 'select 1' 2>&1)" || rc=$?
  if [ "$rc" != 0 ] && grep -qE 'is not currently accepting connections|permission denied for database' <<<"$out"; then ok "database $db: template with connections disabled; refused"
  else bad "database $db: expected a refusal, got: ${out:0:160}"; fi
done
for db in "${NOCONNECT[@]}"; do
  out=""; rc=0; out="$(psql "$(url_with_db "$URL" "$db")" -XAtq -c 'select 1' 2>&1)" || rc=$?
  if [ "$rc" != 0 ] && grep -q 'permission denied for database' <<<"$out"; then ok "database $db: connection refused by privilege"
  else bad "database $db: expected a privilege refusal, got: ${out:0:160}"; fi
done

log "role check: $pass ok, $failn failed"
[ "$failn" = 0 ]
