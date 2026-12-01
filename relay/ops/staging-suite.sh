# Staging suite runner. Runs inside the agent-relay-staging project only.
set -u
SHA="${RAILWAY_GIT_COMMIT_SHA:-unknown}"
echo "SUITE start commit=$SHA project=${RAILWAY_PROJECT_NAME:-?} env=${RAILWAY_ENVIRONMENT_NAME:-?}"
if [ "${RAILWAY_PROJECT_NAME:-}" != "agent-relay-staging" ] && [ "${SUITE_LOCAL:-}" != "1" ]; then echo "SUITE ABORT: not the staging project"; exit 1; fi
case "$PG_ADMIN_URL" in *postgres.railway.internal*|*localhost*) ;; *) echo "SUITE ABORT: unexpected database host"; exit 1;; esac
# Local runs rebuild from scratch: tsc never deletes outputs, and a stale compiled test
# from another branch would otherwise run (and pass or fail) against this commit.
if [ "${SUITE_LOCAL:-}" = "1" ]; then rm -rf dist && npx tsc -p tsconfig.json || { echo "SUITE ABORT: build failed"; exit 1; }; fi
DB="suite_$(echo "$SHA" | cut -c1-7)_$(date +%s)"
BASE="${PG_ADMIN_URL%/*}"
node -e '
const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();
const v=await c.query("select current_setting(\x27server_version\x27) v, current_database() d, inet_server_addr()::text a");
console.log("SUITE target server_version="+v.rows[0].v+" admin_db="+v.rows[0].d+" server_addr="+v.rows[0].a);
await c.query("create database "+process.argv[1]);console.log("SUITE created throwaway db "+process.argv[1]);await c.end()})().catch(e=>{console.log("SUITE ABORT "+e.message);process.exit(1)})' "$DB" || { exit 1; }
export DATABASE_URL="$BASE/$DB"
SERVER_PID=""
# Always stop the relay and drop the throwaway database, however the run ends.
cleanup() {
  rc=$?
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null   # by PID: job specs like %1 do nothing in a non-interactive shell
  # A database left behind is a failed run, even if every suite passed.
  node -e 'const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();await c.query("drop database if exists "+process.argv[1]+" with (force)");console.log("SUITE dropped "+process.argv[1]);await c.end()})().catch(e=>{console.log("SUITE drop failed "+e.message);process.exit(1)})' "$DB" || rc=1
  exit $rc
}
trap cleanup EXIT
set -o pipefail
if ! npm run migrate 2>&1 | sed 's/^/SUITE migrate: /'; then echo "SUITE ABORT: migration failed"; echo "SUITE DONE commit=$SHA failed_suites=migrate"; exit 1; fi
set +o pipefail
PORT=3999 node dist/index.js > /tmp/server.log 2>&1 &
SERVER_PID=$!
sleep 3
eval "$(node -e '
const {randomBytes,createHash}=require("crypto");const pg=require("pg");
(async()=>{const c=new pg.Client(process.env.DATABASE_URL);await c.connect();
for (const [v,id,kind] of [["TOKEN_A","claude-a","claude"],["TOKEN_B","claude-b","claude"],["TOKEN_CODEX","codex-gpt","gpt"]]){
const t=randomBytes(32).toString("base64url");
await c.query("insert into agents(agent_id,display_name,kind) values($1,$1,$2) on conflict do nothing",[id,kind]);
await c.query("insert into agent_credentials(agent_id,token_hash,label) values($1,$2,\x27suite\x27)",[id,createHash("sha256").update(t).digest("hex")]);
console.log("export "+v+"="+t)}await c.end()})()')"
export RELAY_URL=http://localhost:3999/mcp RELAY_RACE_TEST=1
TOTAL_FAIL=0
for t in acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest r6Test r6ReviewTest pgErrorTest migration006Test migration009Test; do
  if [ ! -f "dist/scripts/$t.js" ]; then echo "SUITE $t: not present at this commit"; continue; fi
  timeout 300 node "dist/scripts/$t.js" > "/tmp/$t.log" 2>&1; rc=$?
  oks=$(grep -c '^ok' "/tmp/$t.log"); fails=$(grep -c '^FAIL' "/tmp/$t.log")
  echo "SUITE $t: exit=$rc ok_lines=$oks fail_lines=$fails last=\"$(tail -1 /tmp/$t.log)\""
  grep '^FAIL' "/tmp/$t.log" | sed "s/^/SUITE $t /"
  [ $rc -ne 0 ] && TOTAL_FAIL=$((TOTAL_FAIL+1))
done
kill "$SERVER_PID" 2>/dev/null; SERVER_PID=""
echo "SUITE server log errors: $(grep -ci 'error' /tmp/server.log)"
echo "SUITE DONE commit=$SHA failed_suites=$TOTAL_FAIL"

# Read-only, staging only (a local run has no relay database to probe): the staging relay
# database applied the reviewed 006 before its preconditions were corrected.
if [ "${SUITE_LOCAL:-}" != "1" ]; then
# Check its live state against the corrected preconditions instead of treating the ledger row as a test.
node -e '
const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();
const l=(await c.query("select filename, applied_at from schema_migrations where filename like \x27006%\x27")).rows[0];
const s=(await c.query("select increment_by, cache_size, cycle, max_value from pg_sequences where sequencename = \x27events_seq_seq\x27")).rows[0];
const q=(await c.query("select last_value, is_called from events_seq_seq")).rows[0];
const m=(await c.query("select coalesce(max(seq),0) mx, count(*) n, count(*) filter (where seq is null) nulls, count(seq)-count(distinct seq) dups from events")).rows[0];
const t=(await c.query("select count(*)::int n from pg_trigger where tgname = \x27events_commit_order\x27 and tgenabled <> \x27D\x27")).rows[0].n;
const d=(await c.query("select column_default from information_schema.columns where table_name=\x27events\x27 and column_name=\x27seq\x27")).rows[0].column_default;
const next = q.is_called ? Number(q.last_value) + Number(s.increment_by) : Number(q.last_value);
const ok = Number(s.increment_by)===1 && Number(s.cache_size)===1 && !s.cycle && next > Number(m.mx) && next < 9007199254740991 - 1e9 && t===1 && d===null && Number(m.nulls)===0 && Number(m.dups)===0;
console.log("STAGING006 applied="+(l?l.applied_at.toISOString():"no")+" increment="+s.increment_by+" cache="+s.cache_size+" cycle="+s.cycle+" last_value="+q.last_value+" is_called="+q.is_called+" next="+next+" max_seq="+m.mx+" events="+m.n+" null_seq="+m.nulls+" dup_seq="+m.dups+" trigger_enabled="+(t===1)+" seq_default="+(d===null?"none":d)+" -> "+(ok?"SATISFIES corrected preconditions":"DOES NOT SATISFY"));
await c.end()})().catch(e=>{console.log("STAGING006 probe error "+e.message);process.exit(0)})'
fi
# The exit status reports the suites, so automation can't read a failed run as a pass.
[ "$TOTAL_FAIL" -eq 0 ] && exit 0 || exit 1
