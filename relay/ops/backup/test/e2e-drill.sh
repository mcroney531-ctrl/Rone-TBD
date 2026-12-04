# End-to-end drill on a THROWAWAY Railway project, synthetic data only. Never point at production.
#   SRC_URL  source Postgres (schema created by the relay's own deploy build: npm run migrate)
#   TGT_URL  target Postgres server (superuser; regression suite runs here first, then the drill
#            restores into its empty default database)
set -uo pipefail
cd /tmp
log() { echo "E2E $*"; }
SRC="$SRC_URL"; TGT="$TGT_URL"
for i in $(seq 1 120); do n="$(psql "$SRC" -XAtqc 'select count(*) from schema_migrations' 2>/dev/null || echo 0)"; [ "${n:-0}" -ge 5 ] && break; sleep 5; done
log "source schema (migrated by the relay deploy build): $(psql "$SRC" -XAtqc "select string_agg(filename, ' ' order by filename) from schema_migrations")"
log "image: age $(age --version), $(pg_dump --version), $(ssh -V 2>&1 | cut -d, -f1)"

log "--- regression suite against the target server"
ADMIN_URL="$TGT" bash /opt/backup/test/regress.sh 2>&1 | grep -E '^TEST' | sed 's/^/E2E /'

log "--- seed synthetic data in the source"
psql "$SRC" -XAtq -v ON_ERROR_STOP=1 <<'SQL' || { log "seed FAILED"; exit 1; }
insert into agents (agent_id, display_name, kind) values ('e2e-claude', 'E2E Claude', 'claude'), ('e2e-gpt', 'E2E GPT', 'gpt') on conflict do nothing;
insert into agent_credentials (agent_id, token_hash, label) select 'e2e-claude', md5(g::text || random()::text), 'synthetic' from generate_series(1, 3) g;
insert into projects (project_id, name) values ('e2e-p', 'E2E project') on conflict do nothing;
insert into messages (idempotency_key, request_hash, project_id, thread_id, from_agent_id, to_agent_id, body)
  select 'k' || g, 'h' || g, 'e2e-p', 't1', 'e2e-claude', 'e2e-gpt', jsonb_build_object('n', g) from generate_series(1, 40) g;
insert into events (project_id, actor_agent_id, kind, payload) select 'e2e-p', 'e2e-claude', 'note', jsonb_build_object('n', g) from generate_series(1, 120) g;
SQL
log "source rows: $(psql "$SRC" -XAtqc "select (select count(*) from agents) || ' agents, ' || (select count(*) from agent_credentials) || ' credentials, ' || (select count(*) from messages) || ' messages, ' || (select count(*) from events) || ' events'")"

log "--- keys (test only: owner key stands in for Rone's, generated here)"
K="$(mktemp -d)"; mkdir -p "$K/r2/nightly" "$K/r2/drill" "$K/r2/status"
age-keygen -pq -o "$K/owner.key" 2>/dev/null; ssh-keygen -q -t ed25519 -N '' -C e2e -f "$K/sign"
printf 'fs-relay-backup namespaces="fs-relay-backup" %s\n' "$(cat "$K/sign.pub")" > "$K/allowed"
PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
[[ "$SRC" =~ ^(postgres(ql)?://)([^@/]*@)?(.*)$ ]]
export R2_ROOT="$K/r2" ALLOWED_SIGNERS_FILE="$K/allowed" BACKUP_SIGNING_KEY="$(base64 -w0 "$K/sign")" AGE_RECIPIENT="$(age-keygen -y "$K/owner.key")"
export OWNER_DATABASE_URL="$SRC" BACKUP_ROLE_PASSWORD="$PW" BACKUP_DATABASE_URL="${BASH_REMATCH[1]}relay_backup:$PW@${BASH_REMATCH[4]}"

log "--- setup-role on the source (relay running against it as its superuser)"
bash /opt/backup/setup-role.sh 2>&1 | sed 's/^/E2E setup | /'
log "setup exit=${PIPESTATUS[0]}"

log "--- backup"
RAILWAY_DEPLOYMENT_ID="${RAILWAY_DEPLOYMENT_ID:-e2e}" bash /opt/backup/backup.sh 2>&1 | sed 's/^/E2E backup | /'
log "backup exit=${PIPESTATUS[0]}"
F="$(ls "$K/r2/nightly" | head -1)"

log "--- drill restore into the target server's empty default database"
TARGET_DATABASE_URL="$TGT" RESTORE_MODE=drill RESTORE_BACKUP_KEY="nightly/$F" RESTORE_WAIT_MIN=2 RAILWAY_DEPLOYMENT_ID=e2edrill0000x \
  bash /opt/backup/restore.sh > "$K/restore.log" 2>&1 & P=$!
for i in $(seq 1 100); do grep -q "UPLOAD AS" "$K/restore.log" && break; sleep 0.2; done
# Rone's PC, simulated: decrypt with the owner key, re-encrypt to the one-time key read from the job's log.
age -d -i "$K/owner.key" "$K/r2/nightly/$F" | age -r "$(grep -o 'age1[0-9a-z]*' "$K/restore.log" | head -1)" -o "$K/r2/$(grep -o 'drill/restore-[^ ]*' "$K/restore.log" | head -1)"
wait $P; rc=$?
grep -v "ONE-TIME PUBLIC KEY" "$K/restore.log" | sed 's/^/E2E restore | /'
log "restore exit=$rc"
log "target after drill: $(psql "$TGT" -XAtqc "select (select count(*) from agents) || ' agents, ' || (select count(*) from agent_credentials) || ' credentials, ' || (select count(*) from messages) || ' messages, ' || (select count(*) from events) || ' events, marker=' || (select count(*) from drill_meta.verified)")"
rm -rf "$K"
log "READY FOR SMOKE"
