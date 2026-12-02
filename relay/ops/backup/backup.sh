#!/usr/bin/env bash
# Nightly (or pre-migration) backup of the relay's production database.
#
#   BACKUP_DATABASE_URL  read-only role relay_backup, private network      (sealed)
#   AGE_RECIPIENT        Rone's age PUBLIC key; the job can encrypt, never decrypt
#   R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ENDPOINT                   (sealed)
#   HC_PING_URL          healthchecks.io check                              (sealed)
#   BACKUP_PREFIX        nightly | pre-migration      (both are bucket-locked: no delete, no overwrite)
#
# One snapshot covers the dump, the schema and the counts it is checked against, so concurrent writes
# can't cause a false mismatch. The verification restore runs in a Postgres inside this container.
source "$(dirname "$0")/lib.sh"

# A misconfigured job must alert too, not just stop: refusals ping /fail.
refuse() { echo "BACKUP refused: $1"; hc fail "configuration: $1"; exit 2; }
PREFIX="${BACKUP_PREFIX:-nightly}"
case "$PREFIX" in nightly|pre-migration) ;; *) refuse "BACKUP_PREFIX must be nightly or pre-migration" ;; esac
BACKUP_DATABASE_URL="$(backup_url 2>/dev/null)" || refuse "no database connection configured (BACKUP_DATABASE_URL, or BACKUP_ROLE_PASSWORD with BACKUP_DB_HOST and BACKUP_DB_NAME)"
[ -n "${AGE_RECIPIENT:-}" ] || refuse "AGE_RECIPIENT is not set"
case "$AGE_RECIPIENT" in age1*) ;; *) refuse "AGE_RECIPIENT is not an age public key" ;; esac
# Prove this image can encrypt to the key before touching the database (e.g. a post-quantum key needs age >= 1.3).
echo preflight | age -r "$AGE_RECIPIENT" >/dev/null 2>&1 || refuse "this image cannot encrypt to AGE_RECIPIENT (age $(age --version 2>/dev/null))"

STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
RUN_ID="${RAILWAY_DEPLOYMENT_ID:-local}"
NAME="${STAMP}_${RUN_ID:0:8}.tar.age"
KEY="$PREFIX/$NAME"
WORK="$(mktemp -d)"
STARTED=$(date +%s)
SNAP_PID=""

fail() { log "FAILED: $1"; hc fail "$PREFIX $NAME: $1"; exit 1; }
cleanup() { [ -n "$SNAP_PID" ] && kill "$SNAP_PID" 2>/dev/null; verify_pg_stop; rm -rf "$WORK"; }
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR
trap cleanup EXIT

hc start
log "start $KEY"

# ---------- 1. one snapshot, held open by a background session ----------
# The session exports the snapshot, then waits on a fifo until the dumps are done.
mkfifo "$WORK/hold"
psql "$BACKUP_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 > "$WORK/snap.out" 2> "$WORK/snap.err" <<SQL &
begin isolation level repeatable read read only;
select pg_export_snapshot();
\! cat "$WORK/hold" > /dev/null
commit;
SQL
SNAP_PID=$!
for _ in $(seq 1 100); do [ -s "$WORK/snap.out" ] && break; sleep 0.1; done
SNAPSHOT="$(head -1 "$WORK/snap.out")"
[ -n "$SNAPSHOT" ] || fail "could not export a snapshot ($(head -c 200 "$WORK/snap.err"))"

in_snapshot() { # run one query inside the same snapshot
  psql "$BACKUP_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 \
    -c "begin isolation level repeatable read read only" -c "set transaction snapshot '$SNAPSHOT'" -c "$1" -c "commit"
}
COUNTS_SQL="$(in_snapshot "$SQL_COUNTS_BUILDER")"
COUNTS="$(in_snapshot "select coalesce(json_object_agg(t, n), '{}') from ($COUNTS_SQL) s")"
LEDGER="$(in_snapshot "$SQL_LEDGER")"
SERVER="$(in_snapshot "select current_setting('server_version')")"

pg_dump "$BACKUP_DATABASE_URL" --snapshot="$SNAPSHOT" --format=custom --no-owner --no-acl --file="$WORK/data.dump"
schema_text "$BACKUP_DATABASE_URL" "$SNAPSHOT" > "$WORK/schema.sql"
echo done > "$WORK/hold"; wait "$SNAP_PID" || true; SNAP_PID=""

# Sequences are outside MVCC: record the safety invariant at the source, never exact values.
SEQ_SQL="$(psql "$BACKUP_DATABASE_URL" -XAtq -c "$SQL_SEQ_BUILDER")"
SEQ_SOURCE="$(psql "$BACKUP_DATABASE_URL" -XAtq -c "$SEQ_SQL")"
log "dumped: $(stat -c %s "$WORK/data.dump") bytes, tables=$(jq length <<<"$COUNTS"), rows=$(jq '[.[]] | add // 0' <<<"$COUNTS"), migrations=$(jq length <<<"$LEDGER")"

# ---------- 2. restore inside this container and check it against the snapshot ----------
verify_pg_start
pg_restore --no-owner --no-acl --exit-on-error --dbname="$VERIFY_URL" "$WORK/data.dump" || fail "verification restore failed"
R_COUNTS_SQL="$(psql "$VERIFY_URL" -XAtq -c "$SQL_COUNTS_BUILDER")"
R_COUNTS="$(psql "$VERIFY_URL" -XAtq -c "select coalesce(json_object_agg(t, n), '{}') from ($R_COUNTS_SQL) s")"
R_LEDGER="$(psql "$VERIFY_URL" -XAtq -c "$SQL_LEDGER")"
R_SEQ_SQL="$(psql "$VERIFY_URL" -XAtq -c "$SQL_SEQ_BUILDER")"
R_SEQ="$(psql "$VERIFY_URL" -XAtq -c "$R_SEQ_SQL")"
[ "$(jq -S . <<<"$COUNTS")" = "$(jq -S . <<<"$R_COUNTS")" ] || fail "row counts differ after restore: $(jq -c -n --argjson a "$COUNTS" --argjson b "$R_COUNTS" '[$a|keys[] as $k | select($a[$k] != $b[$k]) | {($k): [$a[$k], $b[$k]]}]')"
[ "$LEDGER" = "$R_LEDGER" ] || fail "migration ledger differs after restore"
jq -e 'all(.[]; .ok)' >/dev/null <<<"$R_SEQ" || fail "sequence invariant broken after restore: $(jq -c '[.[] | select(.ok | not)]' <<<"$R_SEQ")"
schema_text "$VERIFY_URL" > "$WORK/schema.restored.sql"
diff -q "$WORK/schema.sql" "$WORK/schema.restored.sql" >/dev/null || fail "restored schema differs from the snapshot's schema ($(diff "$WORK/schema.sql" "$WORK/schema.restored.sql" | head -5 | tr '\n' ' '))"
verify_pg_stop
log "verified: restore matches the snapshot (counts, ledger, schema), sequence invariant holds"

# ---------- 3. package, encrypt to Rone's public key, upload, read back ----------
jq -n --arg key "$KEY" --arg server "$SERVER" --arg taken "$STAMP" --argjson counts "$COUNTS" \
  --argjson ledger "$LEDGER" --argjson seq_source "$SEQ_SOURCE" \
  --arg dump_sha "$(sha256sum "$WORK/data.dump" | cut -d' ' -f1)" --arg schema_sha "$(sha256sum "$WORK/schema.sql" | cut -d' ' -f1)" \
  '{format: 1, key: $key, taken_at: $taken, server_version: $server, counts: $counts, migrations: $ledger,
    sequence_invariant_at_source: $seq_source, data_dump_sha256: $dump_sha, schema_sha256: $schema_sha}' > "$WORK/manifest.json"
tar -C "$WORK" -cf - manifest.json schema.sql data.dump | age -r "$AGE_RECIPIENT" -o "$WORK/$NAME"
CIPHER_SHA="$(sha256sum "$WORK/$NAME" | cut -d' ' -f1)"
r2_exists "$KEY" && fail "refusing to overwrite an existing object $KEY"
r2_put "$WORK/$NAME" "$KEY"
r2_get "$KEY" "$WORK/readback.age"
[ "$(sha256sum "$WORK/readback.age" | cut -d' ' -f1)" = "$CIPHER_SHA" ] || fail "uploaded object does not match what was sent"
SIZE=$(stat -c %s "$WORK/$NAME")
log "uploaded $KEY: $SIZE bytes, sha256=$CIPHER_SHA, read back and matched"

# ---------- 4. status (informational only; lives outside the locked prefixes) ----------
jq -n --arg key "$KEY" --arg sha "$CIPHER_SHA" --argjson size "$SIZE" --argjson secs "$(( $(date +%s) - STARTED ))" \
  --argjson counts "$COUNTS" --argjson migrations "$(jq length <<<"$LEDGER")" --arg at "$STAMP" \
  '{last_success_at: $at, object: $key, ciphertext_sha256: $sha, bytes: $size, duration_s: $secs, counts: $counts, migrations: $migrations}' > "$WORK/status.json"
r2_put "$WORK/status.json" "status/latest-$PREFIX.json" || log "warning: status file not updated (informational only)"

hc success "$KEY $SIZE bytes, rows=$(jq '[.[]] | add // 0' <<<"$COUNTS")"
log "DONE $KEY in $(( $(date +%s) - STARTED ))s"
