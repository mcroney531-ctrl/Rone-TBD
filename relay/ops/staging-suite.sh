# Staging suite runner. Runs inside the agent-relay-staging project only.
set -u
SHA="${RAILWAY_GIT_COMMIT_SHA:-unknown}"
echo "SUITE start commit=$SHA project=${RAILWAY_PROJECT_NAME:-?} env=${RAILWAY_ENVIRONMENT_NAME:-?}"
if [ "${RAILWAY_PROJECT_NAME:-}" != "agent-relay-staging" ] && [ "${SUITE_LOCAL:-}" != "1" ]; then echo "SUITE ABORT: not the staging project"; exit 1; fi
case "$PG_ADMIN_URL" in *postgres.railway.internal*|*localhost*) ;; *) echo "SUITE ABORT: unexpected database host"; exit 1;; esac
DB="suite_$(echo "$SHA" | cut -c1-7)_$(date +%s)"
BASE="${PG_ADMIN_URL%/*}"
node -e '
const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();
const v=await c.query("select current_setting(\x27server_version\x27) v, current_database() d, inet_server_addr()::text a");
console.log("SUITE target server_version="+v.rows[0].v+" admin_db="+v.rows[0].d+" server_addr="+v.rows[0].a);
await c.query("create database "+process.argv[1]);console.log("SUITE created throwaway db "+process.argv[1]);await c.end()})().catch(e=>{console.log("SUITE ABORT "+e.message);process.exit(1)})' "$DB" || { exit 1; }
export DATABASE_URL="$BASE/$DB"
npm run migrate 2>&1 | sed 's/^/SUITE migrate: /'
PORT=3999 node dist/index.js > /tmp/server.log 2>&1 &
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
for t in acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest r6Test; do
  if [ ! -f "dist/scripts/$t.js" ]; then echo "SUITE $t: not present at this commit"; continue; fi
  timeout 300 node "dist/scripts/$t.js" > "/tmp/$t.log" 2>&1; rc=$?
  oks=$(grep -c '^ok' "/tmp/$t.log"); fails=$(grep -c '^FAIL' "/tmp/$t.log")
  echo "SUITE $t: exit=$rc ok_lines=$oks fail_lines=$fails last=\"$(tail -1 /tmp/$t.log)\""
  grep '^FAIL' "/tmp/$t.log" | sed "s/^/SUITE $t /"
  [ $rc -ne 0 ] && TOTAL_FAIL=$((TOTAL_FAIL+1))
done
kill %1 2>/dev/null
echo "SUITE server log errors: $(grep -ci 'error' /tmp/server.log)"
echo "SUITE DONE commit=$SHA failed_suites=$TOTAL_FAIL"
node -e 'const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();await c.query("drop database "+process.argv[1]+" with (force)");console.log("SUITE dropped "+process.argv[1]);await c.end()})()' "$DB"
exit 0
