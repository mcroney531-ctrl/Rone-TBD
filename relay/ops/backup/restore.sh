#!/usr/bin/env bash
# Restore a backup into an EMPTY database, without Rone's private key ever leaving Rone's PC.
#
#   TARGET_DATABASE_URL  the empty database to restore into                         (sealed)
#   RESTORE_MODE         drill    : scrub every copied credential after verifying
#                        recovery : keep credentials; access stays closed until they're reconciled (RUNBOOK)
#   R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ENDPOINT                             (sealed)
#
# Handoff:
#   1. This job makes a one-time age key pair in memory and prints only its PUBLIC key and the exact object
#      name to upload. Read both from this job's Railway log, never from chat: that log is the trusted channel.
#   2. On Rone's PC: decrypt the backup with Rone's key and re-encrypt it to the one-time key (RUNBOOK).
#   3. Upload the result to R2 under the printed name. Only that name, for this run, is accepted.
#   4. This job decrypts with the one-time key, restores, verifies, and the key dies with the container.
source "$(dirname "$0")/lib.sh"

MODE="${RESTORE_MODE:-}"
case "$MODE" in drill|recovery) ;; *) echo "RESTORE refused: RESTORE_MODE must be drill or recovery"; exit 2 ;; esac
[ -n "${TARGET_DATABASE_URL:-}" ] || { echo "RESTORE refused: TARGET_DATABASE_URL is not set"; exit 2; }
WAIT_MIN="${RESTORE_WAIT_MIN:-60}"
RUN_ID="${RAILWAY_DEPLOYMENT_ID:-local}"
OBJECT="drill/restore-${RUN_ID:0:12}.age"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { log "RESTORE FAILED: $1"; exit 1; }
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR

# ---------- 0. the target must be empty ----------
TABLES="$(psql "$TARGET_DATABASE_URL" -XAtq -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','S','v')")"
[ "$TABLES" = 0 ] || fail "target database is not empty ($TABLES objects in public); refusing to restore over it"

# ---------- 1. one-time key ----------
age-keygen -o "$WORK/one-time.key" 2>/dev/null
ONE_TIME_PUB="$(age-keygen -y "$WORK/one-time.key")"
log "mode=$MODE"
log "ONE-TIME PUBLIC KEY: $ONE_TIME_PUB"
log "UPLOAD AS:           $OBJECT   (bucket ${R2_BUCKET})"
log "waiting up to ${WAIT_MIN} min for the upload"

# ---------- 2. wait for this run's object only ----------
deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
until r2_exists "$OBJECT"; do
  [ "$(date +%s)" -lt "$deadline" ] || fail "nothing uploaded as $OBJECT within ${WAIT_MIN} min"
  sleep 10
done
r2_get "$OBJECT" "$WORK/in.age"
log "received $OBJECT ($(stat -c %s "$WORK/in.age") bytes)"
mkdir "$WORK/x"
age -d -i "$WORK/one-time.key" "$WORK/in.age" | tar -C "$WORK/x" -xf - manifest.json schema.sql data.dump \
  || fail "could not decrypt: the upload was not encrypted to this run's one-time key, or is damaged"
r2_del "$OBJECT" || log "warning: could not delete $OBJECT (it expires within a day anyway)"
rm -f "$WORK/in.age"

M="$WORK/x/manifest.json"
[ "$(sha256sum "$WORK/x/data.dump" | cut -d' ' -f1)" = "$(jq -r .data_dump_sha256 "$M")" ] || fail "data.dump does not match its manifest checksum"
[ "$(sha256sum "$WORK/x/schema.sql" | cut -d' ' -f1)" = "$(jq -r .schema_sha256 "$M")" ] || fail "schema.sql does not match its manifest checksum"
log "backup $(jq -r .key "$M"), taken $(jq -r .taken_at "$M"), server $(jq -r .server_version "$M")"

# ---------- 3. restore, all or nothing ----------
pg_restore --no-owner --no-acl --exit-on-error --single-transaction --dbname="$TARGET_DATABASE_URL" "$WORK/x/data.dump" || fail "pg_restore failed; target left unchanged"

# ---------- 4. verify against the backup's own captured facts (not live production) ----------
C_SQL="$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_COUNTS_BUILDER")"
COUNTS="$(psql "$TARGET_DATABASE_URL" -XAtq -c "select coalesce(json_object_agg(t, n), '{}') from ($C_SQL) s")"
[ "$(jq -S . <<<"$COUNTS")" = "$(jq -S .counts "$M")" ] || fail "row counts differ from the backup's manifest"
[ "$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_LEDGER" | jq -c .)" = "$(jq -c .migrations "$M")" ] || fail "migration ledger differs from the manifest"
S_SQL="$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_SEQ_BUILDER")"
SEQ="$(psql "$TARGET_DATABASE_URL" -XAtq -c "$S_SQL")"
jq -e 'all(.[]; .ok)' >/dev/null <<<"$SEQ" || fail "sequence invariant broken: $(jq -c '[.[] | select(.ok | not)]' <<<"$SEQ")"
schema_text "$TARGET_DATABASE_URL" > "$WORK/restored.sql"
diff -q "$WORK/x/schema.sql" "$WORK/restored.sql" >/dev/null || fail "schema differs from the backup's captured schema: $(diff "$WORK/x/schema.sql" "$WORK/restored.sql" | head -5 | tr '\n' ' ')"
log "verified: counts ($(jq '[.[]] | add // 0' <<<"$COUNTS") rows), migrations ($(jq '.migrations | length' "$M")), sequence invariant, schema"

# ---------- 5. credentials ----------
CRED_TABLES="agent_credentials oauth_access_tokens oauth_refresh_tokens oauth_codes oauth_pending_requests oauth_grant_sessions oauth_grants owner_sessions owner_enrollment_codes webauthn_challenges owner_passkeys"
present=""; for t in $CRED_TABLES; do
  [ "$(psql "$TARGET_DATABASE_URL" -XAtq -c "select to_regclass('public.$t') is not null")" = t ] && present="$present $t"
done
if [ "$MODE" = drill ]; then
  # A drill must never be able to act with production's credentials: remove them all, in one transaction.
  sql="begin;"; for t in $present; do sql="$sql delete from public.$t;"; done; sql="$sql commit;"
  psql "$TARGET_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -c "$sql" >/dev/null
  left=0; for t in $present; do left=$(( left + $(psql "$TARGET_DATABASE_URL" -XAtq -c "select count(*) from public.$t") )); done
  [ "$left" = 0 ] || fail "credential scrub incomplete"
  log "drill: removed every copied credential from:$present"
else
  log "recovery: credentials restored as of $(jq -r .taken_at "$M")."
  log "recovery: DO NOT reopen access yet. Revocations made after that time are lost. Follow RUNBOOK 'Reconcile credentials'."
fi
log "DONE restore into an empty database; one-time key discarded with this container"
