#!/usr/bin/env bash
# Proves relay_backup's limits through actual privileges. default_transaction_read_only is switched OFF
# for these checks on purpose: it is not a security boundary, so it must not be what stops the writes.
source "$(dirname "$0")/lib.sh"
URL="${BACKUP_DATABASE_URL:-$(backup_url)}"
pass=0; failn=0
ok()   { log "ok   $1"; pass=$((pass+1)); }
bad()  { log "FAIL $1"; failn=$((failn+1)); }
denied() { # denied "label" "sql": must fail with insufficient privilege (42501) or must-be-owner
  local out; out="$(psql "${DURL:-$URL}" -XAtq -v ON_ERROR_STOP=1 -c "set default_transaction_read_only = off" -c "begin" -c "$2" -c "rollback" 2>&1)" \
    && bad "$1: was allowed" || { grep -qiE "permission denied|must be owner|must be superuser" <<<"$out" && ok "$1: refused by privileges" || bad "$1: failed for another reason: ${out:0:120}"; }
}
T="$(psql "$URL" -XAtq -c "select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' order by 1 limit 1")"
[ -n "$T" ] && ok "can see tables (first: $T)" || bad "no readable tables"
denied "insert"           "insert into public.$T default values"
denied "update"           "update public.$T set $(psql "$URL" -XAtq -c "select attname from pg_attribute where attrelid='public.$T'::regclass and attnum>0 and not attisdropped limit 1") = null"
denied "delete"           "delete from public.$T"
denied "truncate"         "truncate public.$T"
denied "create table"     "create table public.backup_probe (x int)"
denied "create schema"    "create schema backup_probe"
denied "drop table"       "drop table public.$T"
denied "alter table"      "alter table public.$T add column backup_probe int"
denied "read passwords"   "select rolpassword from pg_authid"
denied "become the owner" "set role $(psql "$URL" -XAtq -c "select pg_catalog.pg_get_userbyid(relowner) from pg_class where oid='public.$T'::regclass")"
attrs="$(psql "$URL" -XAtq -c "select rolsuper::int::text||rolcreaterole::int::text||rolcreatedb::int::text||rolreplication::int::text||rolbypassrls::int::text from pg_roles where rolname=current_user")"
[ "$attrs" = 00000 ] && ok "no superuser, createrole, createdb, replication or bypassrls" || bad "role attributes too broad ($attrs)"
members="$(psql "$URL" -XAtq -c "select count(*) from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname=current_user")"
[ "$members" = 0 ] && ok "member of no other role" || bad "member of $members other roles"
# Every table is readable (pg_dump needs all of them).
unreadable="$(psql "$URL" -XAtq -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','S') and not has_table_privilege(c.oid,'select')")"
[ "$unreadable" = 0 ] && ok "every table and sequence in public is readable" || bad "$unreadable tables or sequences not readable"
# Other databases on this server: the role must not be able to read anything in them. (Postgres lets any
# role connect to a database by default; what matters is that no table there grants it SELECT.)
self="$(psql "$URL" -XAtq -c "select current_database()")"
for db in $(psql "$URL" -XAtq -c "select datname from pg_database where not datistemplate and datname <> current_database() order by 1"); do
  other="${URL/\/$self/\/$db}"
  r="$(psql "$other" -XAtq -c "select count(*) filter (where has_table_privilege(c.oid,'select'))||'/'||count(*) from pg_class c join pg_namespace s on s.oid=c.relnamespace where c.relkind in ('r','p','v','m','S') and s.nspname not in ('pg_catalog','information_schema') and s.nspname not like 'pg_toast%'" 2>/dev/null || echo "no-connect")"
  case "$r" in
    no-connect) ok "database $db: cannot connect" ;;
    0/*) ok "database $db: can read none of its ${r#0/} application tables" ;;
    *) bad "database $db: can read ${r%/*} of ${r#*/} tables; stop and review" ;;
  esac
  # Reading isn't the only risk: prove it can't leave anything behind there either.
  if [ "$r" != no-connect ]; then
    DURL="$other" denied "database $db: create table" "create table public.backup_probe (x int)"
    DURL="$other" denied "database $db: create schema" "create schema backup_probe"
  fi
done
log "role check: $pass ok, $failn failed"
[ "$failn" = 0 ]
