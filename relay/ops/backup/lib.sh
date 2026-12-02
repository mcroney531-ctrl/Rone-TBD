# Shared helpers, sourced by backup.sh and restore.sh. Never prints secrets or connection strings.
set -Eeuo pipefail
umask 077

log() { printf 'BACKUP %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# ---------- R2, through rclone. Credentials come only from the environment (sealed variables). ----------
# no_check_bucket: the token is object-scoped and cannot create or inspect the bucket itself.
export RCLONE_CONFIG_R2_TYPE="${RCLONE_CONFIG_R2_TYPE:-s3}"
export RCLONE_CONFIG_R2_PROVIDER="${RCLONE_CONFIG_R2_PROVIDER:-Cloudflare}"
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-}"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-}"
export RCLONE_CONFIG_R2_ENDPOINT="${R2_ENDPOINT:-}"
export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
R2_BUCKET="${R2_BUCKET:-fs-relay-backups}"
R2_ROOT="${R2_ROOT:-r2:$R2_BUCKET}"   # tests point this at a local directory

r2_exists() { rclone lsf --files-only "$R2_ROOT/$(dirname "$1")/" 2>/dev/null | grep -qxF "$(basename "$1")"; }
r2_put()    { rclone copyto --quiet "$1" "$R2_ROOT/$2"; }
r2_get()    { rclone copyto --quiet "$R2_ROOT/$1" "$2"; }
r2_del()    { rclone deletefile --quiet "$R2_ROOT/$1" 2>/dev/null; }
r2_ls()     { rclone lsf --files-only "$R2_ROOT/$1" 2>/dev/null; }

# ---------- healthchecks.io. Optional, so tests can run without it. ----------
hc() { # hc start|success|fail [message]
  [ -n "${HC_PING_URL:-}" ] || return 0
  local suffix=""
  case "$1" in start) suffix=/start ;; fail) suffix=/fail ;; esac
  curl -fsS -m 10 --retry 3 --data-raw "${2:-}" "$HC_PING_URL$suffix" >/dev/null || log "warning: healthchecks ping ($1) did not go through"
}

# ---------- a throwaway Postgres inside this container, unix socket only ----------
VERIFY_DIR="${TMPDIR:-/tmp}/verify-pg-$$"
verify_pg_start() {
  rm -rf "$VERIFY_DIR"; mkdir -p "$VERIFY_DIR/sock"
  initdb -D "$VERIFY_DIR/data" -U verify --auth=trust >/dev/null
  pg_ctl -D "$VERIFY_DIR/data" -o "-k $VERIFY_DIR/sock -c listen_addresses=''" -w -l "$VERIFY_DIR/log" start >/dev/null
  createdb -h "$VERIFY_DIR/sock" -U verify verify
  VERIFY_URL="postgresql://verify@/verify?host=$VERIFY_DIR/sock"
}
verify_pg_stop() { if [ -d "$VERIFY_DIR/data" ]; then pg_ctl -D "$VERIFY_DIR/data" -m immediate stop >/dev/null 2>&1 || true; fi; rm -rf "$VERIFY_DIR"; }

# ---------- facts about a database ----------
# Exact row counts for every table in public, as JSON. Pass the SQL through a caller-provided psql
# runner so the backup can take them inside its exported snapshot.
SQL_COUNTS_BUILDER="select coalesce(string_agg(format('select %L t, count(*) n from public.%I', c.relname, c.relname), ' union all ' order by c.relname), 'select null::text t, 0::bigint n where false')
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')"
SQL_LEDGER="select coalesce(json_agg(filename order by filename), '[]') from schema_migrations"

# Sequence safety invariant. Sequence state is NOT covered by MVCC snapshots, so it is never compared
# for equality; instead, for every sequence owned by a column, the next value it would hand out must be
# above that column's current maximum. Builds one query; returns [{sequence, column, ok}, ...].
SQL_SEQ_BUILDER="select coalesce('select coalesce(json_agg(x order by x->>''sequence''), ''[]'') from (' || string_agg(format(
    'select json_build_object(''sequence'', %L, ''column'', %L, ''ok'',
        (select coalesce(s.last_value + s.increment_by, s.start_value) from pg_sequences s where s.schemaname = ''public'' and s.sequencename = %L)
        > coalesce((select max(%I) from public.%I), 0)) x',
    sq.relname, t.relname || '.' || a.attname, sq.relname, a.attname, t.relname), ' union all ') || ') q',
  'select ''[]''::json')
  from pg_class sq
  join pg_namespace n on n.oid = sq.relnamespace and n.nspname = 'public'
  join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = sq.oid and d.refclassid = 'pg_class'::regclass and d.deptype in ('a','i')
  join pg_class t on t.oid = d.refobjid
  join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
  where sq.relkind = 'S'"

# Schema as text, comparable across servers: no owners, no privileges, no comments, no blank lines.
# The \restrict/\unrestrict lines newer pg_dump emits carry a random key, so they're dropped too.
schema_text() { pg_dump "$1" --schema-only --no-owner --no-acl ${2:+--snapshot="$2"} | grep -v -e '^--' -e '^$' -e '^\\restrict' -e '^\\unrestrict' -e '^SET ' -e '^SELECT pg_catalog.set_config'; }

# The backup role's URL, built from non-secret parts plus the sealed password, so no full URL with a
# password ever has to be pasted anywhere. BACKUP_DATABASE_URL, if set, wins.
backup_url() {
  if [ -n "${BACKUP_DATABASE_URL:-}" ]; then printf '%s' "$BACKUP_DATABASE_URL"; return; fi
  printf 'postgresql://relay_backup:%s@%s:%s/%s' "${BACKUP_ROLE_PASSWORD:?}" "${BACKUP_DB_HOST:?}" "${BACKUP_DB_PORT:-5432}" "${BACKUP_DB_NAME:?}"
}
