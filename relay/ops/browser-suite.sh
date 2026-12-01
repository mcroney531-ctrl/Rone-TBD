# Runs the OAuth acceptance test (Chromium + virtual passkey) against a throwaway
# database on the staging Postgres server. Staging project only; never logs secrets
# (the test generates its own and scans the server log for them).
set -u
SHA="${RAILWAY_GIT_COMMIT_SHA:-unknown}"
echo "BSUITE start commit=$SHA project=${RAILWAY_PROJECT_NAME:-?} env=${RAILWAY_ENVIRONMENT_NAME:-?}"
[ "${RAILWAY_PROJECT_NAME:-}" = "agent-relay-staging" ] || { echo "BSUITE ABORT: not the staging project"; exit 1; }
case "$PG_ADMIN_URL" in *postgres.railway.internal*) ;; *) echo "BSUITE ABORT: unexpected database host"; exit 1;; esac
DB="bsuite_$(echo "$SHA" | cut -c1-7)_$(date +%s)"
node -e '
const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();
const v=await c.query("select current_setting($1) v",["server_version"]);console.log("BSUITE target server_version="+v.rows[0].v);
await c.query("create database "+process.argv[1]);console.log("BSUITE created throwaway db "+process.argv[1]);await c.end()})().catch(e=>{console.log("BSUITE ABORT "+e.message);process.exit(1)})' "$DB" || exit 1
export DATABASE_URL="${PG_ADMIN_URL%/*}/$DB"
# Always drop the throwaway database, however the run ends.
# A database left behind is a failed run, even if the suite passed.
cleanup() {
  rc=$?
  node -e 'const pg=require("pg");(async()=>{const c=new pg.Client(process.env.PG_ADMIN_URL);await c.connect();await c.query("drop database if exists "+process.argv[1]+" with (force)");console.log("BSUITE dropped "+process.argv[1]);await c.end()})().catch(e=>{console.log("BSUITE drop failed "+e.message);process.exit(1)})' "$DB" || rc=1
  exit $rc
}
trap cleanup EXIT
npm run migrate > /tmp/migrate.log 2>&1 || { sed 's/^/BSUITE migrate: /' /tmp/migrate.log; echo "BSUITE ABORT: migration failed"; echo "BSUITE DONE commit=$SHA exit=migrate"; exit 1; }
grep -E "applying|complete" /tmp/migrate.log | sed 's/^/BSUITE migrate: /'
RELAY_OAUTH_TEST=1 timeout 400 node test/oauthTest.mjs > /tmp/oauth.log 2>&1; rc=$?
echo "BSUITE oauthTest: exit=$rc ok_lines=$(grep -c '^ok' /tmp/oauth.log) fail_lines=$(grep -c '^FAIL' /tmp/oauth.log) last=\"$(tail -1 /tmp/oauth.log)\""
grep '^FAIL' /tmp/oauth.log | cut -c1-200 | sed 's/^/BSUITE /'
grep '^concurrent-refresh outcome' /tmp/oauth.log | sed 's/^/BSUITE /'
echo "BSUITE DONE commit=$SHA exit=$rc"
# The exit status is the suite's, so automation can't read a failed run as a pass.
exit $rc
