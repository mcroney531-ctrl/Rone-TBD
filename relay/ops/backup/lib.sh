# Shared helpers, sourced by backup.sh, restore.sh, setup-role.sh and verify-role.sh.
# Never prints secrets or connection strings.
set -Eeuo pipefail
shopt -s inherit_errexit
umask 077

BACKUP_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INVENTORY="${INVENTORY_FILE:-$BACKUP_HOME/tables.inventory}"
ALLOWED_SIGNERS="${ALLOWED_SIGNERS_FILE:-$BACKUP_HOME/allowed_signers}"
SIGN_NAMESPACE="fs-relay-backup"

log() { printf 'BACKUP %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# A directory for key material: memory-backed /dev/shm when the container has it, else the container's
# own temp directory (discarded with the container). Says which, so the log never overstates it.
secure_dir() {
  local d
  if [ -d /dev/shm ] && [ -w /dev/shm ] && d="$(mktemp -d -p /dev/shm 2>/dev/null)"; then
    log "key material is held in memory-backed /dev/shm" >&2
  else
    d="$(mktemp -d)"; log "key material is held in the container's temp directory (no writable /dev/shm)" >&2
  fi
  printf '%s' "$d"
}

# ---------- R2. Credentials come only from the environment (sealed variables). ----------
# Reads and listings go through rclone. Writes do not: rclone 1.60 silently drops the If-None-Match
# header on uploads, and every rclone upload to R2 ended with a 501 on a follow-up request (masked only
# by rclone's retry). Writes are one SigV4-signed curl PUT each (see r2_signed_put).
# no_check_bucket: the token is object-scoped and cannot create or inspect the bucket itself.
export RCLONE_CONFIG_R2_TYPE="${RCLONE_CONFIG_R2_TYPE:-s3}"
export RCLONE_CONFIG_R2_PROVIDER="${RCLONE_CONFIG_R2_PROVIDER:-Cloudflare}"
export RCLONE_CONFIG_R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-}"
export RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-}"
export RCLONE_CONFIG_R2_ENDPOINT="${R2_ENDPOINT:-}"
export RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
R2_BUCKET="${R2_BUCKET:-fs-relay-backups}"
R2_ROOT="${R2_ROOT:-r2:$R2_BUCKET}"   # tests point this at a local directory

# r2_exists KEY: 0 present, 1 absent, 2 the listing itself failed. A failed listing is never "absent".
r2_exists() {
  local listing
  listing="$(rclone lsf --files-only "$R2_ROOT/$(dirname "$1")/" 2>/dev/null)" || return 2
  grep -qxF "$(basename "$1")" <<<"$listing" || return 1
}
# One SigV4-signed PUT of FILE to KEY. Sets R2_LAST_STATUS to the HTTP status ("000" if no response
# arrived). Credentials reach curl through its config on stdin, never its argument list; curl's own
# output and error text are discarded, so neither the signed request nor the account endpoint can reach
# a log. No retries: a retry could hide an ambiguous outcome. -q (which must be curl's first argument)
# stops curl loading any default config (.curlrc), which could add retries, tracing or extra output;
# and only an exact three-digit status is accepted, anything else is treated as no response.
R2_LAST_STATUS=""
r2_signed_put() { # r2_signed_put FILE KEY MAX_SECONDS [create-only]
  local inm=() code
  [[ "$2" =~ ^[A-Za-z0-9._/-]+$ ]] || { R2_LAST_STATUS="bad-key"; return 1; }
  [ "${4:-}" = create-only ] && inm=(-H "If-None-Match: *")
  code="$(printf 'user = "%s:%s"\n' "${R2_ACCESS_KEY_ID:-}" "${R2_SECRET_ACCESS_KEY:-}" \
    | curl -q -K - -sS -o /dev/null -w '%{http_code}' --max-time "$3" --aws-sigv4 "aws:amz:auto:s3" \
        -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" "${inm[@]}" -X PUT -T "$1" \
        "${R2_ENDPOINT%/}/$R2_BUCKET/$2" 2>/dev/null)" || true
  [[ "$code" =~ ^[0-9]{3}$ ]] && R2_LAST_STATUS="$code" || R2_LAST_STATUS=000
}
# Create-only upload. Returns 0 created (HTTP 200); 1 refused because an object already exists (412 from
# If-None-Match, or 409 from the bucket lock); 2 any other outcome, including no response. Outcome 2 is
# AMBIGUOUS: R2 may have stored the object even though no success arrived. Nothing here deletes or
# overwrites in that case; the caller fails visibly. (The bucket lock is the primary guarantee for
# nightly/ and pre-migration/; If-None-Match also covers the race between the existence check and the write.)
# When R2_ROOT is a local directory (the test suites), the same contract is implemented on the filesystem.
r2_put_new() {
  if [[ "$R2_ROOT" != r2:* ]]; then
    local dest="$R2_ROOT/$2"
    # The source must be a readable regular file; anything else is a local failure, not "exists".
    [ -f "$1" ] && [ -r "$1" ] || { R2_LAST_STATUS=000; return 2; }
    mkdir -p "$(dirname "$dest")" || { R2_LAST_STATUS=000; return 2; }
    # Any existing destination, including a symlink or a device, exists.
    if [ -e "$dest" ] || [ -L "$dest" ]; then R2_LAST_STATUS=412; return 1; fi
    # One open, one descriptor: dd conv=excl opens the destination with O_CREAT|O_EXCL and writes the content
    # through that same descriptor. O_EXCL fails if any name is there, a symlink included (it is never
    # followed), so concurrent writers cannot both succeed and no path is reopened for the write.
    # "exists" (412) only when dd's error ENDS with the EEXIST text (the path is quoted earlier in the line
    # and may contain anything) AND a name is now at the destination. Any other failure, a partial write
    # included, is uncertain.
    local err
    if err="$(LC_ALL=C dd if="$1" of="$dest" conv=excl status=none 2>&1)"; then R2_LAST_STATUS=200; return 0; fi
    if [[ "$err" == *": File exists" ]] && { [ -e "$dest" ] || [ -L "$dest" ]; }; then R2_LAST_STATUS=412; return 1; fi
    R2_LAST_STATUS=000; return 2
  fi
  r2_signed_put "$1" "$2" 600 create-only
  case "$R2_LAST_STATUS" in 200) return 0 ;; 412|409) return 1 ;; *) return 2 ;; esac
}
# Status file: a plain signed PUT (status/ is not locked and is overwritten each run). Bounded, so it
# never holds up the success ping. 0 on HTTP 200, 1 otherwise.
r2_put_status() {
  if [[ "$R2_ROOT" != r2:* ]]; then mkdir -p "$(dirname "$R2_ROOT/$2")" && cp "$1" "$R2_ROOT/$2"; return; fi
  r2_signed_put "$1" "$2" 60
  [ "$R2_LAST_STATUS" = 200 ]
}
r2_get()     { rclone copyto --quiet "$R2_ROOT/$1" "$2"; }
r2_del()     { rclone deletefile --quiet "$R2_ROOT/$1" 2>/dev/null; }

# ---------- healthchecks.io. Optional, so tests can run without it. ----------
# curl's own error text is discarded: the ping URL is a secret and must never reach a log.
hc() { # hc start|success|fail [message]
  [ -n "${HC_PING_URL:-}" ] || return 0
  local suffix="" rc=0
  case "$1" in start) suffix=/start ;; fail) suffix=/fail ;; esac
  curl -fsS -m 10 --retry 3 --data-raw "${2:-}" "$HC_PING_URL$suffix" >/dev/null 2>&1 || rc=$?
  [ "$rc" = 0 ] || log "warning: healthchecks ping ($1) did not go through (curl exit $rc)"
  return 0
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

# ---------- connection URLs ----------
# url_with_db URL DB: the same connection, pointed at another database. Parses the URI into authority,
# path and query and rebuilds it with the name percent-encoded; no substring replacement.
url_with_db() {
  local re='^(postgres(ql)?://[^/?#]*)(/[^?#]*)?(\?[^#]*)?$'
  [[ "$1" =~ $re ]] || { echo "url_with_db: unsupported connection URL form" >&2; return 1; }
  printf '%s/%s%s' "${BASH_REMATCH[1]}" "$(jq -rn --arg d "$2" '$d|@uri')" "${BASH_REMATCH[4]}"
}
# The backup role's URL, built from non-secret parts plus the sealed password, so no full URL with a
# password ever has to be pasted anywhere. BACKUP_DATABASE_URL, if set, wins.
backup_url() {
  if [ -n "${BACKUP_DATABASE_URL:-}" ]; then printf '%s' "$BACKUP_DATABASE_URL"; return; fi
  printf 'postgresql://relay_backup:%s@%s:%s/%s' "${BACKUP_ROLE_PASSWORD:?}" "${BACKUP_DB_HOST:?}" "${BACKUP_DB_PORT:-5432}" "${BACKUP_DB_NAME:?}"
}

# ---------- table inventory ----------
inventory() { awk -v k="$1" '$1 == k { print $2 }' "$INVENTORY"; }   # inventory credential|data

# ---------- signatures (provenance of every backup) ----------
# The backup job signs each manifest with its own key (sealed BACKUP_SIGNING_KEY); restore verifies it
# against the public key pinned in allowed_signers before anything reaches pg_restore.
sign_file()   { ssh-keygen -Y sign -q -f "$1" -n "$SIGN_NAMESPACE" "$2" </dev/null >/dev/null 2>&1; }
verify_file() { ssh-keygen -Y verify -f "$ALLOWED_SIGNERS" -I "$SIGN_NAMESPACE" -n "$SIGN_NAMESPACE" -s "$1.sig" <"$1" >/dev/null 2>&1; }
signers_pinned() { grep -qE '^fs-relay-backup[[:space:]].*ssh-ed25519 ' "$ALLOWED_SIGNERS" 2>/dev/null; }

# ---------- facts about a database ----------
# Exact row counts for every table in public, as a query that returns one JSON object.
SQL_COUNTS_BUILDER="select 'select coalesce(json_object_agg(t, n), ''{}'') from (' || coalesce(string_agg(format('select %L t, count(*) n from public.%I', c.relname, c.relname), ' union all ' order by c.relname), 'select null::text t, 0::bigint n where false') || ') s'
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')"
SQL_LEDGER="select coalesce(json_agg(filename order by filename), '[]') from schema_migrations"

# Count of user-created objects in the current database: anything with an OID at or above
# FirstNormalObjectId (16384) in any per-database object catalog. initdb's own objects (pg_catalog,
# information_schema, the public schema, plpgsql) are all below it, so an empty database reports 0.
# Subscriptions live in a shared catalog but belong to one database (subdbid), so they count too.
SQL_USER_OBJECTS="select (select count(*) from pg_namespace where oid >= 16384) + (select count(*) from pg_class where oid >= 16384)
  + (select count(*) from pg_type where oid >= 16384) + (select count(*) from pg_proc where oid >= 16384)
  + (select count(*) from pg_collation where oid >= 16384) + (select count(*) from pg_conversion where oid >= 16384)
  + (select count(*) from pg_operator where oid >= 16384) + (select count(*) from pg_opclass where oid >= 16384)
  + (select count(*) from pg_opfamily where oid >= 16384) + (select count(*) from pg_am where oid >= 16384)
  + (select count(*) from pg_ts_config where oid >= 16384) + (select count(*) from pg_ts_dict where oid >= 16384)
  + (select count(*) from pg_ts_parser where oid >= 16384) + (select count(*) from pg_ts_template where oid >= 16384)
  + (select count(*) from pg_extension where oid >= 16384) + (select count(*) from pg_language where oid >= 16384)
  + (select count(*) from pg_cast where oid >= 16384) + (select count(*) from pg_transform where oid >= 16384)
  + (select count(*) from pg_event_trigger where oid >= 16384) + (select count(*) from pg_publication where oid >= 16384)
  + (select count(*) from pg_foreign_data_wrapper where oid >= 16384) + (select count(*) from pg_foreign_server where oid >= 16384)
  + (select count(*) from pg_user_mapping where oid >= 16384) + (select count(*) from pg_default_acl where oid >= 16384)
  + (select count(*) from pg_statistic_ext where oid >= 16384) + (select count(*) from pg_largeobject_metadata)
  + (select count(*) from pg_subscription where subdbid = (select oid from pg_database where datname = current_database()))"

# Sequence safety invariant. Sequence state is outside MVCC snapshots, so it is never compared for
# equality. For each sequence in public: the next value it will actually hand out (from the sequence's
# own last_value and is_called, not pg_sequences, which is null after setval(..., false)) must be above
# the owning column's maximum and within the sequence's bounds. Descending, cycling and unowned
# sequences, and sequences with CACHE > 1 (whose last_value runs ahead of values other sessions still
# hold), are refused as unsupported; the relay uses none. Returns a query yielding
# [{sequence, column, ok, detail}, ...].
SQL_SEQ_BUILDER="$(cat <<'SQL'
with seqs as (
  select sq.oid, sq.relname from pg_class sq join pg_namespace n on n.oid = sq.relnamespace
  where n.nspname = 'public' and sq.relkind = 'S'
), owned as (
  select s.oid, s.relname, t.relname as tname, a.attname as col
  from seqs s
  join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = s.oid and d.refclassid = 'pg_class'::regclass and d.deptype in ('a','i')
  join pg_class t on t.oid = d.refobjid
  join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
), parts as (
  select format($q$select json_build_object('sequence', %L, 'column', %L, 'ok', v.ok, 'detail', v.detail) x from (
      select (p.seqincrement > 0 and not p.seqcycle and p.seqcache = 1 and st.nxt <= p.seqmax and (m.mx is null or st.nxt > m.mx)) as ok,
             format('next=%%s max=%%s increment=%%s cycle=%%s cache=%%s', st.nxt, m.mx, p.seqincrement, p.seqcycle, p.seqcache) as detail
      from (select case when s.is_called then s.last_value::numeric + p2.seqincrement else s.last_value::numeric end as nxt
              from public.%I s, pg_sequence p2 where p2.seqrelid = %s) st,
           (select max(%I)::numeric as mx from public.%I) m,
           pg_sequence p where p.seqrelid = %s) v$q$,
    o.relname, o.tname || '.' || o.col, o.relname, o.oid, o.col, o.tname, o.oid) as q
  from owned o
  union all
  select format($q$select json_build_object('sequence', %L, 'column', null, 'ok', false, 'detail', 'not owned by a column (unsupported)') x$q$, s.relname)
  from seqs s where s.oid not in (select oid from owned)
)
select coalesce('select coalesce(json_agg(x order by x->>''sequence''), ''[]'') from (' || string_agg(q, ' union all ') || ') z',
                'select ''[]''::json')
from parts
SQL
)"

# Schema as text, comparable across servers: no owners, no privileges. Only pg_dump's own boilerplate
# is removed (comment headers, blank lines, SET lines, the search_path reset, \restrict/\unrestrict with
# their random key), and only outside dollar-quoted function bodies, which are compared verbatim.
schema_text() {
  pg_dump "$1" --schema-only --no-owner --no-acl ${2:+--snapshot="$2"} | awk '
    # A small SQL scanner. State carried across lines:
    #   tag  the dollar-quote delimiter of the body we are inside ("" if none); only that exact tag ends it
    #   q    "s" inside a single-quoted string ("e" for an E-string, where backslash escapes), "d" inside a
    #        double-quoted identifier, "" otherwise
    # Dollar tags inside strings or identifiers, or glued to an identifier, are not delimiters. Boilerplate
    # is filtered only from lines that start outside any body, string or identifier.
    function scan(line,   i, n, c, prev, rest) {
      n = length(line); i = 1
      while (i <= n) {
        c = substr(line, i, 1)
        if (tag != "") {
          if (c == "$" && substr(line, i, length(tag)) == tag) { i += length(tag); tag = ""; continue }
          i++; continue
        }
        if (q == "s" || q == "e") {
          if (q == "e" && c == "\\") { i += 2; continue }
          if (c == "\047") q = ""
          i++; continue
        }
        if (q == "d") { if (c == "\"") q = ""; i++; continue }
        if (c == "-" && substr(line, i, 2) == "--") break
        prev = (i > 1) ? substr(line, i - 1, 1) : ""
        if (c == "\047") { q = (prev == "E" || prev == "e") ? "e" : "s"; i++; continue }
        if (c == "\"") { q = "d"; i++; continue }
        if (c == "$" && prev !~ /[A-Za-z0-9_$]/) {
          rest = substr(line, i)
          if (match(rest, /^\$([A-Za-z_][A-Za-z_0-9]*)?\$/)) { tag = substr(rest, 1, RLENGTH); i += RLENGTH; continue }
        }
        i++
      }
    }
    {
      line = $0
      if (tag == "" && q == "") {
        if (line == "" || line == "--" || line ~ /^-- /) next
        if (line ~ /^\\(restrict|unrestrict) [A-Za-z0-9]+$/) next
        if (line ~ /^SET [a-z_]+ = .*;$/) next
        if (line ~ /^SELECT pg_catalog\.set_config\(.search_path., .., false\);$/) next
      }
      print line
      scan(line)
    }'
}
