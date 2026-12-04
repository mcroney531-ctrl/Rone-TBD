#!/usr/bin/env bash
# Restore a backup into an EMPTY database, without Rone's private key ever leaving Rone's PC.
#
#   TARGET_DATABASE_URL  the empty database to restore into                         (sealed)
#   RESTORE_MODE         drill    : copied credentials are deleted inside the restore transaction, so they
#                                   are never committed to the drill database
#                        recovery : credentials kept; access stays closed until they're reconciled (RUNBOOK)
#   RESTORE_BACKUP_KEY   the backup selected for this restore, e.g. nightly/2026-12-05T08-17-00Z_ab12cd34.tar.age.
#                        Set in this service's Railway configuration (the trusted channel), never taken from R2.
#   R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_ENDPOINT                             (sealed)
#
# Handoff:
#   1. This job makes a one-time age key pair and prints only its PUBLIC key and the exact object name to
#      upload. Read both from this job's Railway log, never from chat: that log is the trusted channel.
#   2. On Rone's PC: decrypt the backup with Rone's key and re-encrypt it to the one-time key (RUNBOOK).
#   3. Upload the result to R2 under the printed name. Only that name, for this run, is looked at.
#   4. Provenance: the archive's manifest must carry a valid signature from the backup job (public key
#      pinned in allowed_signers) and must name RESTORE_BACKUP_KEY, and every file must match the
#      manifest's checksums, all before anything reaches the database. Encryption alone proves nothing
#      about who produced an archive; the signature does.
source "$(dirname "$0")/lib.sh"

MODE="${RESTORE_MODE:-}"; WORK=""; SECDIR=""; OBJECT=""
fail() {
  if [ "${BASH_SUBSHELL:-0}" -gt 0 ]; then exit 1; fi
  log "RESTORE FAILED: $1"
  [ "$MODE" != drill ] || log "DRILL TARGET IS NOT VALID: do not run the smoke test against it; delete the drill database or project."
  exit 1
}
cleanup() { [ -z "$WORK" ] || rm -rf "$WORK"; [ -z "$SECDIR" ] || rm -rf "$SECDIR"; }
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR
trap cleanup EXIT

case "$MODE" in drill|recovery) ;; *) fail "RESTORE_MODE must be drill or recovery" ;; esac
[ -n "${TARGET_DATABASE_URL:-}" ] || fail "TARGET_DATABASE_URL is not set"
[ -n "${RESTORE_BACKUP_KEY:-}" ] || fail "RESTORE_BACKUP_KEY is not set (the backup selected for this restore)"
[[ "$RESTORE_BACKUP_KEY" =~ ^(nightly|pre-migration)/[0-9T:Z_a-zA-Z.-]+\.tar\.age$ ]] || fail "RESTORE_BACKUP_KEY is not a backup object name"
signers_pinned || fail "no signing public key is pinned in allowed_signers"
WAIT_MIN="${RESTORE_WAIT_MIN:-60}"
RUN_ID="${RAILWAY_DEPLOYMENT_ID:-local}"
OBJECT="drill/restore-${RUN_ID:0:12}.age"
WORK="$(mktemp -d)"; SECDIR="$(secure_dir)"

# ---------- 0. the target must be empty: no user objects of any kind ----------
OBJECTS="$(psql "$TARGET_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -c "
  select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_toast')
       + (select count(*) from pg_namespace where nspname not in ('public','information_schema') and nspname !~ '^pg_')
       + (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog','information_schema'))
       + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_toast')
       + (select count(*) from pg_largeobject_metadata)
       + (select count(*) from pg_extension where extname <> 'plpgsql')")"
[ "$OBJECTS" = 0 ] || fail "target database is not empty ($OBJECTS user objects); refusing to restore over it"

# ---------- 1. one-time key ----------
age-keygen -o "$SECDIR/one-time.key" 2>/dev/null
ONE_TIME_PUB="$(age-keygen -y "$SECDIR/one-time.key")"
log "mode=$MODE  selected backup: $RESTORE_BACKUP_KEY"
log "ONE-TIME PUBLIC KEY: $ONE_TIME_PUB"
log "UPLOAD AS:           $OBJECT   (bucket ${R2_BUCKET})"
log "waiting up to ${WAIT_MIN} min for the upload"

# ---------- 2. wait for this run's object only ----------
deadline=$(( $(date +%s) + WAIT_MIN * 60 )); warned=0
while :; do
  rc=0; r2_exists "$OBJECT" || rc=$?
  [ "$rc" != 0 ] || break
  if [ "$rc" = 2 ] && [ "$warned" = 0 ]; then log "warning: could not list R2; still waiting"; warned=1; fi
  [ "$(date +%s)" -lt "$deadline" ] || fail "nothing uploaded as $OBJECT within ${WAIT_MIN} min"
  sleep 10
done
r2_get "$OBJECT" "$WORK/in.age" || fail "could not download $OBJECT"
log "received $OBJECT ($(stat -c %s "$WORK/in.age") bytes)"
mkdir "$WORK/x"
age -d -i "$SECDIR/one-time.key" "$WORK/in.age" | tar -C "$WORK/x" --no-same-owner --no-same-permissions -xf - manifest.json manifest.json.sig schema.sql data.dump \
  || fail "could not decrypt or unpack: not encrypted to this run's one-time key, truncated, or not a backup archive"
rm -f "$WORK/in.age" "$SECDIR/one-time.key"
for f in manifest.json manifest.json.sig schema.sql data.dump; do
  [ -f "$WORK/x/$f" ] && [ ! -L "$WORK/x/$f" ] || fail "archive member $f is not a regular file"
done

# ---------- 3. provenance, selection and integrity, before anything touches the database ----------
M="$WORK/x/manifest.json"
verify_file "$M" || fail "manifest signature is missing or invalid: this archive was not produced by the backup job"
[ "$(jq -r .format "$M")" = 2 ] || fail "unsupported manifest format"
[ "$(jq -r .key "$M")" = "$RESTORE_BACKUP_KEY" ] || fail "archive is backup $(jq -r .key "$M"), not the selected $RESTORE_BACKUP_KEY"
[ "$(sha256sum "$WORK/x/data.dump" | cut -d' ' -f1)" = "$(jq -r .data_dump_sha256 "$M")" ] || fail "data.dump does not match its signed manifest"
[ "$(sha256sum "$WORK/x/schema.sql" | cut -d' ' -f1)" = "$(jq -r .schema_sha256 "$M")" ] || fail "schema.sql does not match its signed manifest"
log "verified provenance: signed by the backup job, backup $(jq -r .key "$M"), taken $(jq -r .taken_at "$M"), server $(jq -r .server_version "$M")"

# ---------- 4. table inventory: every table must be known, so no credential table can slip through ----------
DUMP_TABLES="$(pg_restore -l "$WORK/x/data.dump" | awk '$4 == "TABLE" && $5 != "DATA" { print $5 "." $6 }' | sort -u)"
UNKNOWN="$(comm -23 <(printf '%s\n' "$DUMP_TABLES") <({ inventory credential; inventory data; } | sed 's/^/public./' | sort -u) | tr '\n' ' ')"
if [ -n "${UNKNOWN// /}" ]; then
  [ "$MODE" = recovery ] || fail "tables not in tables.inventory: $UNKNOWN (classify them before drilling)"
  log "WARNING: tables not in tables.inventory: $UNKNOWN. Treat them as credentials until reviewed."
fi
PRESENT_CRED="$(comm -12 <(printf '%s\n' "$DUMP_TABLES") <(inventory credential | sed 's/^/public./' | sort -u) | sed 's/^public\.//' | tr '\n' ' ')"

# ---------- 5. restore, all or nothing. In a drill the credential deletion is in the same transaction ----------
pg_restore --no-owner --no-acl -f "$WORK/restore.sql" "$WORK/x/data.dump" || fail "could not read the dump"
: > "$WORK/scrub.sql"
if [ "$MODE" = drill ] && [ -n "${PRESENT_CRED// /}" ]; then
  # Prove each credential table restored completely (its count matches the signed manifest), then empty them.
  for t in $PRESENT_CRED; do
    printf "do \$s\$ begin if (select count(*) from public.%s) <> %s then raise exception 'credential table %s restored %% rows, manifest says %s', (select count(*) from public.%s); end if; end \$s\$;\n" \
      "$t" "$(jq -r --arg t "$t" '.counts[$t]' "$M")" "$t" "$(jq -r --arg t "$t" '.counts[$t]' "$M")" "$t" >> "$WORK/scrub.sql"
  done
  printf 'truncate %s;\n' "$(for t in $PRESENT_CRED; do printf 'public.%s, ' "$t"; done | sed 's/, $//')" >> "$WORK/scrub.sql"
fi
psql "$TARGET_DATABASE_URL" -X -q -1 -v ON_ERROR_STOP=1 -f "$WORK/restore.sql" -f "$WORK/scrub.sql" >/dev/null \
  || fail "restore failed and was rolled back; the target is unchanged"
rm -f "$WORK/restore.sql"

# ---------- 6. verify against the backup's own signed facts (not live production) ----------
COUNTS="$(psql "$TARGET_DATABASE_URL" -XAtq -c "$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_COUNTS_BUILDER")")"
EXPECTED="$(jq -c .counts "$M")"
if [ "$MODE" = drill ]; then
  EXPECTED="$(jq -c --arg c "$PRESENT_CRED" '($c | split(" ") | map(select(. != ""))) as $cred | with_entries(if (.key | IN($cred[])) then .value = 0 else . end)' <<<"$EXPECTED")"
fi
[ "$(jq -S . <<<"$COUNTS")" = "$(jq -S . <<<"$EXPECTED")" ] || fail "row counts differ from the signed manifest: $(jq -c -n --argjson a "$EXPECTED" --argjson b "$COUNTS" '[$a|keys[] as $k | select($a[$k] != $b[$k]) | {($k): [$a[$k], $b[$k]]}]')"
[ "$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_LEDGER" | jq -c .)" = "$(jq -c .migrations "$M")" ] || fail "migration ledger differs from the signed manifest"
SEQ="$(psql "$TARGET_DATABASE_URL" -XAtq -c "$(psql "$TARGET_DATABASE_URL" -XAtq -c "$SQL_SEQ_BUILDER")")"
jq -e 'all(.[]; .ok)' >/dev/null <<<"$SEQ" || fail "sequence invariant broken: $(jq -c '[.[] | select(.ok | not)]' <<<"$SEQ")"
RESTORED_SCHEMA="$(schema_text "$TARGET_DATABASE_URL")"
[ "$(cat "$WORK/x/schema.sql")" = "$RESTORED_SCHEMA" ] || fail "schema differs from the backup's captured schema: $(diff "$WORK/x/schema.sql" <(printf '%s\n' "$RESTORED_SCHEMA") | head -5 | tr '\n' ' ')"
log "verified: counts ($(jq '[.[]] | add // 0' <<<"$COUNTS") rows), migrations ($(jq '.migrations | length' "$M")), sequence invariant, schema"

# ---------- 7. credentials and the drill marker ----------
if [ "$MODE" = drill ]; then
  left=0; for t in $PRESENT_CRED; do left=$(( left + $(psql "$TARGET_DATABASE_URL" -XAtq -c "select count(*) from public.$t") )); done
  [ "$left" = 0 ] || fail "credential tables are not empty after the restore transaction"
  # Only a fully verified drill gets this marker; drill-smoke refuses to start without it.
  psql "$TARGET_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -1 -c "create schema drill_meta" \
    -c "create table drill_meta.verified (backup_key text not null, verified_at timestamptz not null default now())" \
    -c "insert into drill_meta.verified (backup_key) values ('$(jq -r .key "$M" | sed "s/'/''/g")')" >/dev/null
  log "drill: copied credentials were never committed (deleted inside the restore transaction):${PRESENT_CRED:+ $PRESENT_CRED}"
else
  log "recovery: credentials restored as of $(jq -r .taken_at "$M")."
  log "recovery: DO NOT reopen access yet. Revocations made after that time are lost. Follow RUNBOOK 'Reconcile credentials'."
fi
r2_del "$OBJECT" || log "warning: could not delete $OBJECT (it expires within a day anyway)"
log "DONE restore into an empty database; one-time key discarded"
