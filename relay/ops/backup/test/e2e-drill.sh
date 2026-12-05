# End-to-end drill on a THROWAWAY Railway project, synthetic data only. Never point at production.
#   SRC_URL  source Postgres (schema created by the relay's own deploy build: npm run migrate)
#   TGT_URL  target Postgres server (superuser; the regression suite runs here first, then the drill
#            restores into its empty default database)
# Every stage must succeed and the target state is asserted; the last line is "E2E PASS" (exit 0) or
# "E2E FAIL: <reason>" (exit 1). The smoke test then runs separately, from the relay's deploy build.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"; cd /tmp
log() { echo "E2E $*"; }
die() { log "FAIL: $*"; exit 1; }
SRC="${SRC_URL:?}"; TGT="${TGT_URL:?}"
log "running commit ${RAILWAY_GIT_COMMIT_SHA:-unknown}, deployment ${RAILWAY_DEPLOYMENT_ID:-unknown}"
for i in $(seq 1 120); do n="$(psql "$SRC" -XAtqc 'select count(*) from schema_migrations' 2>/dev/null || echo 0)"; [ "${n:-0}" -ge 5 ] && break; sleep 5; done
[ "${n:-0}" -ge 5 ] || die "source schema never appeared"
log "source schema (migrated by the relay deploy build): $(psql "$SRC" -XAtqc "select string_agg(filename, ' ' order by filename) from schema_migrations")"
log "image: age $(age --version), $(pg_dump --version), $(ssh -V 2>&1 | cut -d, -f1)"

log "--- regression suite against the target server"
ADMIN_URL="$TGT" bash $HERE/test/regress.sh > /tmp/regress.out 2>&1; rrc=$?
grep -E '^TEST' /tmp/regress.out | sed 's/^/E2E /'
[ "$rrc" = 0 ] && grep -qE '^TEST SUMMARY [0-9]+ ok, 0 failed$' /tmp/regress.out || die "regression suite failed (exit $rrc)"

log "--- seed synthetic data in the source"
psql "$SRC" -XAtq -v ON_ERROR_STOP=1 <<'SQL' || die "seeding failed"
insert into agents (agent_id, display_name, kind) values ('e2e-claude', 'E2E Claude', 'claude'), ('e2e-gpt', 'E2E GPT', 'gpt') on conflict do nothing;
insert into agent_credentials (agent_id, token_hash, label) select 'e2e-claude', md5(g::text || random()::text), 'synthetic' from generate_series(1, 3) g;
insert into projects (project_id, name) values ('e2e-p', 'E2E project') on conflict do nothing;
insert into messages (idempotency_key, request_hash, project_id, thread_id, from_agent_id, to_agent_id, body)
  select 'k' || g, 'h' || g, 'e2e-p', 't1', 'e2e-claude', 'e2e-gpt', jsonb_build_object('n', g) from generate_series(1, 40) g;
insert into events (project_id, actor_agent_id, kind, payload) select 'e2e-p', 'e2e-claude', 'note', jsonb_build_object('n', g) from generate_series(1, 120) g;
SQL
# When the OAuth schema (008) is present, put at least one row in every OAuth and owner table, so the
# drill's credential handling is exercised on populated tables.
psql "$SRC" -XAtq -v ON_ERROR_STOP=1 <<'SQL' || die "seeding OAuth tables failed"
do $seed$ begin
  if to_regclass('public.oauth_clients') is null then return; end if;
  insert into oauth_clients (client_id, client_name, redirect_uris, metadata) values ('e2e-client', 'E2E client', '["https://example.invalid/cb"]', '{}');
  insert into oauth_grants (grant_id, agent_id, client_id, scopes, resource) values ('e2e-grant', 'e2e-gpt', 'e2e-client', array['relay'], 'https://relay.invalid/mcp');
  insert into oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge, resource, expires_at)
    values (md5('e2e-code'), 'e2e-client', 'e2e-gpt', array['relay'], 'https://example.invalid/cb', 'challenge', 'https://relay.invalid/mcp', now() + interval '5 minutes');
  insert into oauth_access_tokens (token_hash, grant_id, expires_at) values (md5('e2e-access'), 'e2e-grant', now() + interval '1 hour');
  insert into oauth_refresh_tokens (token_hash, grant_id, status) values (md5('e2e-refresh'), 'e2e-grant', 'active');
  insert into oauth_grant_sessions (grant_id, fingerprint) values ('e2e-grant', 'e2e-fingerprint');
  insert into oauth_pending_requests (request_hash, client_id, redirect_uri, code_challenge, scopes, resource, expires_at)
    values (md5('e2e-pending'), 'e2e-client', 'https://example.invalid/cb', 'challenge', array['relay'], 'https://relay.invalid/mcp', now() + interval '5 minutes');
  insert into owner_passkeys (credential_id, public_key) values ('e2e-passkey', '\x0102'::bytea);
  insert into owner_enrollment_codes (code_hash, purpose, expires_at) values (md5('e2e-enroll'), 'enroll', now() + interval '10 minutes');
  insert into owner_sessions (session_hash, expires_at) values (md5('e2e-session'), now() + interval '1 day');
  insert into webauthn_challenges (challenge, purpose, bound_to, expires_at) values (md5('e2e-challenge'), 'login', 'owner', now() + interval '5 minutes');
  insert into audit_log (kind, actor) values ('e2e', 'e2e');
end $seed$;
SQL
# Exact row count of every table in public, as one JSON object.
COUNTS_SQL="select 'select coalesce(json_object_agg(t, n), ''{}'') from (' || coalesce(string_agg(format('select %L t, count(*) n from public.%I', c.relname, c.relname), ' union all ' order by c.relname), 'select null::text t, 0::bigint n where false') || ') s' from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')"
counts() { psql "$1" -XAtq -v ON_ERROR_STOP=1 -c "$(psql "$1" -XAtq -v ON_ERROR_STOP=1 -c "$COUNTS_SQL")"; }
CRED="$(awk '$1 == "credential" { print $2 }' "$HERE/tables.inventory" | jq -R . | jq -sc .)"
SRC_COUNTS="$(counts "$SRC")" || die "could not count source rows"
log "source rows: $(jq -c . <<<"$SRC_COUNTS")"
log "populated credential tables in the source: $(jq -r --argjson c "$CRED" '[to_entries[] | select(.key as $k | $c | index($k)) | select(.value > 0) | .key] | length' <<<"$SRC_COUNTS") of $(jq -r --argjson c "$CRED" '[keys[] | select(. as $k | $c | index($k))] | length' <<<"$SRC_COUNTS") present"

log "--- keys (test only: the owner key stands in for Rone's and is generated here)"
K="$(mktemp -d)"; mkdir -p "$K/r2/nightly" "$K/r2/drill" "$K/r2/status"
age-keygen -pq -o "$K/owner.key" 2>/dev/null && ssh-keygen -q -t ed25519 -N '' -C e2e -f "$K/sign" || die "key generation failed"
printf 'fs-relay-backup namespaces="fs-relay-backup" %s\n' "$(cat "$K/sign.pub")" > "$K/allowed"
PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
[[ "$SRC" =~ ^(postgres(ql)?://)([^@/]*@)?(.*)$ ]] || die "cannot parse SRC_URL"
export R2_ROOT="$K/r2" ALLOWED_SIGNERS_FILE="$K/allowed" BACKUP_SIGNING_KEY="$(base64 -w0 "$K/sign")" AGE_RECIPIENT="$(age-keygen -y "$K/owner.key")"
export OWNER_DATABASE_URL="$SRC" BACKUP_ROLE_PASSWORD="$PW" BACKUP_DATABASE_URL="${BASH_REMATCH[1]}relay_backup:$PW@${BASH_REMATCH[4]}"

log "--- setup-role on the source (relay running against it as its superuser)"
bash $HERE/setup-role.sh > "$K/setup.log" 2>&1; src=$?
sed 's/^/E2E setup | /' "$K/setup.log"
[ "$src" = 0 ] || die "setup-role exited $src"

log "--- backup"
bash $HERE/backup.sh > "$K/backup.log" 2>&1; brc=$?
sed 's/^/E2E backup | /' "$K/backup.log"
[ "$brc" = 0 ] || die "backup exited $brc"
F="$(ls "$K/r2/nightly" | head -1)"; [ -n "$F" ] || die "no backup object was written"

log "--- drill restore into the target server's empty default database"
TARGET_DATABASE_URL="$TGT" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$F" RESTORE_WAIT_MIN=2 RAILWAY_DEPLOYMENT_ID=e2edrill0000x \
  bash $HERE/restore.sh > "$K/restore.log" 2>&1 & P=$!
for i in $(seq 1 100); do grep -q "UPLOAD AS" "$K/restore.log" && break; sleep 0.2; done
# Rone's PC, simulated: decrypt with the owner key, re-encrypt to the one-time key read from the job's log.
age -d -i "$K/owner.key" "$K/r2/nightly/$F" | age -r "$(grep -o 'age1[0-9a-z]*' "$K/restore.log" | head -1)" -o "$K/r2/$(grep -o 'drill/restore-[^ ]*' "$K/restore.log" | head -1)" \
  || die "simulated handoff failed"
rc=0; wait $P || rc=$?
grep -v "ONE-TIME PUBLIC KEY" "$K/restore.log" | sed 's/^/E2E restore | /'
[ "$rc" = 0 ] || die "restore exited $rc"

TGT_COUNTS="$(counts "$TGT")" || die "could not count target rows"
MARKER="$(psql "$TGT" -XAtqc 'select count(*) from drill_meta.verified')" || die "no drill marker"
log "target rows after drill: $(jq -c . <<<"$TGT_COUNTS"), marker=$MARKER"
# Credential tables must be empty; every other table's row count must match the source.
EXPECTED="$(jq -c --argjson c "$CRED" 'with_entries(if (.key as $k | $c | index($k)) then .value = 0 else . end)' <<<"$SRC_COUNTS")"
[ "$(jq -S . <<<"$TGT_COUNTS")" = "$(jq -S . <<<"$EXPECTED")" ] \
  || die "target differs from expectation: $(jq -c -n --argjson a "$EXPECTED" --argjson b "$TGT_COUNTS" '[($a + $b) | keys[] as $k | select($a[$k] != $b[$k]) | {($k): [$a[$k], $b[$k]]}]')"
log "every credential table empty, every data table's row count equal to the source (a row-count comparison; the restored data itself comes from a dump whose checksum restore.sh verified against the signed manifest)"
[ "$MARKER" = 1 ] || die "drill marker missing"
rm -rf "$K"
log "PASS (ready for smoke)"
