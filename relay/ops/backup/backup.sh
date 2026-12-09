#!/usr/bin/env bash
# Nightly (or pre-migration) backup of the relay's production database.
#
#   BACKUP_ROLE_PASSWORD + BACKUP_DB_HOST/PORT/NAME   read-only role relay_backup, private network (password sealed)
#   AGE_RECIPIENT        Rone's age PUBLIC key; the job can encrypt, never decrypt
#   BACKUP_SIGNING_KEY   base64 of the job's OpenSSH ed25519 private key (sealed); its public half is
#                        pinned in allowed_signers, and restore refuses any manifest it didn't sign.
#                        This protects against a compromised storage side (R2 token, planted objects),
#                        not against a compromise of these backup services themselves.
#   R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ENDPOINT                   (sealed)
#   HC_PING_URL          healthchecks.io check                              (sealed)
#   BACKUP_PREFIX        nightly | pre-migration      (both are bucket-locked: no delete, no overwrite)
#
# One snapshot covers the dump, the schema and the counts it is checked against, so concurrent writes
# can't cause a false mismatch. The verification restore runs in a Postgres inside this container.
source "$(dirname "$0")/lib.sh"

# ---------- 0. failure reporting first, before anything that can fail ----------
PREFIX="${BACKUP_PREFIX:-nightly}"
NAME="(not named yet)"; WORK=""; SECDIR=""; SNAP_PID=""
fail() {
  # Inside a command substitution, just stop; the parent reports once.
  if [ "${BASH_SUBSHELL:-0}" -gt 0 ]; then exit 1; fi
  log "FAILED: $1"; hc fail "$PREFIX $NAME: $1"; exit 1
}
refuse() { log "refused: $1"; hc fail "configuration: $1"; exit 2; }
stop_holder() {
  [ -n "$SNAP_PID" ] || return 0
  kill -TERM -- "-$SNAP_PID" 2>/dev/null || kill -TERM "$SNAP_PID" 2>/dev/null || true
  local i; for i in $(seq 1 50); do kill -0 "$SNAP_PID" 2>/dev/null || break; sleep 0.1; done
  kill -KILL -- "-$SNAP_PID" 2>/dev/null || true
  wait "$SNAP_PID" 2>/dev/null || true; SNAP_PID=""
}
cleanup() { stop_holder; verify_pg_stop; [ -z "$WORK" ] || rm -rf "$WORK"; [ -z "$SECDIR" ] || rm -rf "$SECDIR"; }
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR
trap cleanup EXIT

# ---------- 1. configuration, all checked before touching the database ----------
case "$PREFIX" in nightly|pre-migration) ;; *) refuse "BACKUP_PREFIX must be nightly or pre-migration" ;; esac
BACKUP_DATABASE_URL="$(backup_url 2>/dev/null)" || refuse "no database connection configured (BACKUP_ROLE_PASSWORD with BACKUP_DB_HOST and BACKUP_DB_NAME)"
[ -n "${AGE_RECIPIENT:-}" ] || refuse "AGE_RECIPIENT is not set"
case "$AGE_RECIPIENT" in age1*) ;; *) refuse "AGE_RECIPIENT is not an age public key" ;; esac
echo preflight | age -r "$AGE_RECIPIENT" >/dev/null 2>&1 || refuse "this image cannot encrypt to AGE_RECIPIENT (age $(age --version 2>/dev/null || echo '?'))"
[ -n "${BACKUP_SIGNING_KEY:-}" ] || refuse "BACKUP_SIGNING_KEY is not set"
signers_pinned || refuse "no signing public key is pinned in allowed_signers"
WORK="$(mktemp -d)" || refuse "cannot create a work directory"
SECDIR="$(secure_dir)" || refuse "cannot create a directory for key material"
base64 -d <<<"$BACKUP_SIGNING_KEY" > "$SECDIR/sign.key" 2>/dev/null || refuse "BACKUP_SIGNING_KEY is not valid base64"
echo preflight > "$WORK/preflight"
{ sign_file "$SECDIR/sign.key" "$WORK/preflight" && verify_file "$WORK/preflight"; } \
  || refuse "BACKUP_SIGNING_KEY does not produce signatures that verify against the pinned public key"

STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
RUN_ID="${RAILWAY_DEPLOYMENT_ID:-local}"
NAME="${STAMP}_${RUN_ID:0:8}.tar.age"
KEY="$PREFIX/$NAME"
STARTED=$(date +%s)

hc start
log "start $KEY"

# ---------- 2. one snapshot, held open by a background session ----------
# The holder runs in its own process group so cleanup can stop it and the child waiting on the fifo.
# The server ends it on its own if it is ever left idle in its transaction.
mkfifo "$WORK/hold"
setsid psql "$BACKUP_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 > "$WORK/snap.out" 2> "$WORK/snap.err" <<SQL &
set application_name = 'relay-backup-snapshot';
set idle_in_transaction_session_timeout = '${SNAPSHOT_MAX_IDLE:-30min}';
begin isolation level repeatable read read only;
select pg_export_snapshot();
\! cat "$WORK/hold" > /dev/null
commit;
SQL
SNAP_PID=$!
# setsid takes effect a moment after the fork: wait for it, and fail if the holder never leads its own group.
for _ in $(seq 1 50); do [ "$(awk '{print $5}' "/proc/$SNAP_PID/stat" 2>/dev/null)" = "$SNAP_PID" ] && break; sleep 0.05; done
[ "$(awk '{print $5}' "/proc/$SNAP_PID/stat" 2>/dev/null)" = "$SNAP_PID" ] || fail "snapshot holder is not in its own process group"
for _ in $(seq 1 100); do [ -s "$WORK/snap.out" ] && break; kill -0 "$SNAP_PID" 2>/dev/null || break; sleep 0.1; done
SNAPSHOT="$(head -1 "$WORK/snap.out")"
[ -n "$SNAPSHOT" ] || fail "could not export a snapshot ($(head -c 200 "$WORK/snap.err" | tr '\n' ' '))"
[ -z "${BACKUP_TEST_PAUSE_AFTER_SNAPSHOT:-}" ] || sleep "$BACKUP_TEST_PAUSE_AFTER_SNAPSHOT"   # tests only

in_snapshot() { # run one query inside the same snapshot
  psql "$BACKUP_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 \
    -c "begin isolation level repeatable read read only" -c "set transaction snapshot '$SNAPSHOT'" -c "$1" -c "commit"
}
COUNTS="$(in_snapshot "$(in_snapshot "$SQL_COUNTS_BUILDER")")"
LEDGER="$(in_snapshot "$SQL_LEDGER")"
SERVER="$(in_snapshot "select current_setting('server_version')")"
pg_dump "$BACKUP_DATABASE_URL" --snapshot="$SNAPSHOT" --format=custom --no-owner --no-acl --file="$WORK/data.dump"
SCHEMA="$(schema_text "$BACKUP_DATABASE_URL" "$SNAPSHOT")"; printf '%s\n' "$SCHEMA" > "$WORK/schema.sql"

# Release the holder: bounded, and it must have stayed alive and finished cleanly.
kill -0 "$SNAP_PID" 2>/dev/null || fail "snapshot holder ended early ($(head -c 200 "$WORK/snap.err" | tr '\n' ' '))"
timeout 30 bash -c 'echo done > "$1"' _ "$WORK/hold" || fail "could not release the snapshot holder"
for _ in $(seq 1 300); do kill -0 "$SNAP_PID" 2>/dev/null || break; sleep 0.1; done
kill -0 "$SNAP_PID" 2>/dev/null && fail "snapshot holder did not finish after release"
HOLDER_RC=0; wait "$SNAP_PID" || HOLDER_RC=$?; SNAP_PID=""
[ "$HOLDER_RC" = 0 ] || fail "snapshot holder ended with an error ($(head -c 200 "$WORK/snap.err" | tr '\n' ' '))"

# Sequences are outside MVCC: check the safety invariant at the source (a broken one is a production
# problem worth an alert), and record it.
SEQ_SOURCE="$(psql "$BACKUP_DATABASE_URL" -XAtq -c "$(psql "$BACKUP_DATABASE_URL" -XAtq -c "$SQL_SEQ_BUILDER")")"
jq -e 'all(.[]; .ok)' >/dev/null <<<"$SEQ_SOURCE" || fail "sequence invariant broken at the source: $(jq -c '[.[] | select(.ok | not)]' <<<"$SEQ_SOURCE")"
DUMP_BYTES="$(stat -c %s "$WORK/data.dump")"; TABLES="$(jq length <<<"$COUNTS")"; ROWS="$(jq '[.[]] | add // 0' <<<"$COUNTS")"
log "dumped: $DUMP_BYTES bytes, tables=$TABLES, rows=$ROWS, migrations=$(jq length <<<"$LEDGER")"

# ---------- 3. restore inside this container and check it against the snapshot ----------
verify_pg_start
pg_restore --no-owner --no-acl --exit-on-error --dbname="$VERIFY_URL" "$WORK/data.dump" || fail "verification restore failed"
R_COUNTS="$(psql "$VERIFY_URL" -XAtq -c "$(psql "$VERIFY_URL" -XAtq -c "$SQL_COUNTS_BUILDER")")"
R_LEDGER="$(psql "$VERIFY_URL" -XAtq -c "$SQL_LEDGER")"
R_SEQ="$(psql "$VERIFY_URL" -XAtq -c "$(psql "$VERIFY_URL" -XAtq -c "$SQL_SEQ_BUILDER")")"
[ "$(jq -S . <<<"$COUNTS")" = "$(jq -S . <<<"$R_COUNTS")" ] || fail "row counts differ after restore: $(jq -c -n --argjson a "$COUNTS" --argjson b "$R_COUNTS" '[$a|keys[] as $k | select($a[$k] != $b[$k]) | {($k): [$a[$k], $b[$k]]}]')"
[ "$LEDGER" = "$R_LEDGER" ] || fail "migration ledger differs after restore"
jq -e 'all(.[]; .ok)' >/dev/null <<<"$R_SEQ" || fail "sequence invariant broken after restore: $(jq -c '[.[] | select(.ok | not)]' <<<"$R_SEQ")"
R_SCHEMA="$(schema_text "$VERIFY_URL")"
[ "$SCHEMA" = "$R_SCHEMA" ] || fail "restored schema differs from the snapshot's schema ($(diff <(printf '%s\n' "$SCHEMA") <(printf '%s\n' "$R_SCHEMA") | head -5 | tr '\n' ' '))"
verify_pg_stop
log "verified: restore matches the snapshot (counts, ledger, schema), sequence invariant holds at source and restore"

# ---------- 4. sign, package, encrypt to Rone's public key, upload (create-only), read back ----------
DUMP_SHA="$(sha256sum "$WORK/data.dump" | cut -d' ' -f1)"; SCHEMA_SHA="$(sha256sum "$WORK/schema.sql" | cut -d' ' -f1)"
jq -n --arg key "$KEY" --arg server "$SERVER" --arg taken "$STAMP" --argjson counts "$COUNTS" \
  --argjson ledger "$LEDGER" --argjson seq_source "$SEQ_SOURCE" --arg dump_sha "$DUMP_SHA" --arg schema_sha "$SCHEMA_SHA" \
  '{format: 2, key: $key, taken_at: $taken, server_version: $server, counts: $counts, migrations: $ledger,
    sequence_invariant_at_source: $seq_source, data_dump_sha256: $dump_sha, schema_sha256: $schema_sha}' > "$WORK/manifest.json"
sign_file "$SECDIR/sign.key" "$WORK/manifest.json" || fail "could not sign the manifest"
verify_file "$WORK/manifest.json" || fail "manifest signature does not verify"
rm -f "$SECDIR/sign.key"
tar -C "$WORK" -cf - manifest.json manifest.json.sig schema.sql data.dump | age -r "$AGE_RECIPIENT" -o "$WORK/$NAME"
CIPHER_SHA="$(sha256sum "$WORK/$NAME" | cut -d' ' -f1)"
EXISTS=0; r2_exists "$KEY" || EXISTS=$?
case "$EXISTS" in
  0) fail "refusing to overwrite an existing object $KEY" ;;
  1) ;;
  *) fail "could not list R2 to check for $KEY" ;;
esac
rc=0; r2_put_new "$WORK/$NAME" "$KEY" || rc=$?
case "$rc" in
  0) ;;
  1) fail "upload of $KEY refused: an object already exists at that key (HTTP $R2_LAST_STATUS); nothing was overwritten" ;;
  *) fail "upload outcome of $KEY is UNCERTAIN (HTTP $R2_LAST_STATUS): R2 may have stored it. Nothing was deleted or overwritten; check that object before trusting or discarding it" ;;
esac
r2_get "$KEY" "$WORK/readback.age" || fail "could not read back $KEY"
[ "$(sha256sum "$WORK/readback.age" | cut -d' ' -f1)" = "$CIPHER_SHA" ] || fail "uploaded object $KEY does not match what was sent; investigate before trusting it"
SIZE="$(stat -c %s "$WORK/$NAME")"
log "uploaded $KEY: $SIZE bytes, sha256=$CIPHER_SHA, read back and matched"

# ---------- 5. status (informational only; outside the locked prefixes; bounded) ----------
jq -n --arg key "$KEY" --arg sha "$CIPHER_SHA" --argjson size "$SIZE" --argjson secs "$(( $(date +%s) - STARTED ))" \
  --argjson counts "$COUNTS" --argjson migrations "$(jq length <<<"$LEDGER")" --arg at "$STAMP" \
  '{last_success_at: $at, object: $key, ciphertext_sha256: $sha, bytes: $size, duration_s: $secs, counts: $counts, migrations: $migrations}' > "$WORK/status.json"
r2_put_status "$WORK/status.json" "status/latest-$PREFIX.json" || log "warning: status file not updated (informational only)"

hc success "$KEY $SIZE bytes, rows=$ROWS"
log "DONE $KEY in $(( $(date +%s) - STARTED ))s"
