#!/usr/bin/env bash
# Production-data migration rehearsal runner. Runs from the relay directory of ONE candidate build
# (Railway service `runner` in project agent-relay-rehearsal, redeployed per phase at the phase's commit).
#
#   PHASE=pre        59310aa  base facts on the restored copy (read-only)
#   PHASE=r45        de00d8a  006 on the main line, lock probes, suites on a clone
#   PHASE=r45rb      59310aa  rollback checks on a post-006 clone: application rollback, and 006 schema reversal
#   PHASE=r6         8d78ec8  007+009 on the main line, lock probes, suites, boundary on production data, rollback fixtures
#   PHASE=r6rb       de00d8a | 59310aa  rollback past/after 009: B8 revocation first, cross-project key replay, old suites
#   PHASE=oauth      02bb57b  008 on the main line, lock probes, suites, revoke-all, cleanup timing
#   PHASE=oauthrb    8d78ec8  application rollback to R6 on a 008 database
#   PHASE=final      02bb57b  final smoke on the fully migrated main line with OAuth disabled
#   PHASE=teardown   any      drop every rehearsal database except the restored base
#
# Databases (all on the rehearsal server): railway = the drill-mode restore (never modified),
# main = the line migrated step by step like production, others = throwaway clones.
set -u
SHA="${RAILWAY_GIT_COMMIT_SHA:-unknown}"; PHASE="${PHASE:-}"
say() { echo "REH $*"; }
say "start phase=$PHASE commit=$SHA project=${RAILWAY_PROJECT_NAME:-?}"
# ---- guards: rehearsal project, rehearsal Postgres, verified drill restore, Postgres 18, no credentials ----
if [ "${RAILWAY_PROJECT_NAME:-}" != "agent-relay-rehearsal" ] && [ "${REH_LOCAL:-}" != "1" ]; then say "ABORT: not the rehearsal project"; exit 1; fi
case "${PG_ADMIN_URL:-}" in *@postgres.railway.internal:*|*@localhost:*|*@127.0.0.1:*) ;; *) say "ABORT: unexpected database host"; exit 1;; esac
cp "$(dirname "$0")/rh.mjs" ./.rh.mjs && cp "$(dirname "$0")/mcp.mjs" ./.mcp.mjs || { say "ABORT: cannot stage helpers"; exit 1; }
rh() { node ./.rh.mjs "$@"; }
rh guard || exit 1

FAILS=0; SERVER_PID=""
fail() { say "FAIL $*"; FAILS=$((FAILS+1)); }
stop_relay() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; SERVER_PID=""; }
trap 'stop_relay' EXIT
url() { node -e "const a=process.env.PG_ADMIN_URL;const b=a.replace(/\/[^/?]*(\?.*)?$/,'');const qs=a.includes('?')?a.slice(a.indexOf('?')):'';console.log(b+'/'+process.argv[1]+qs)" "$1"; }
start_relay() { # start_relay DB [extra env assignments...]
  local db="$1"; shift
  env DATABASE_URL="$(url "$db")" PORT=3999 "$@" node dist/index.js > /tmp/server.log 2>&1 & SERVER_PID=$!
  for i in $(seq 1 60); do node -e 'fetch("http://localhost:3999/healthz").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' && { say "relay up on $db (commit $SHA)"; return 0; }; sleep 0.5; done
  fail "relay did not come up on $db"; tail -5 /tmp/server.log | sed 's/^/REH server: /'; return 1
}
migrate() { # migrate DB LABEL TABLES : runs this commit's migrator with lock-wait probes on TABLES
  local db="$1" label="$2" tables="$3"
  rm -f /tmp/probe.out; node ./.rh.mjs probe "$db" "$tables" /tmp/probe.out & local probe=$!
  sleep 1
  local t0; t0=$(date +%s%3N)
  DATABASE_URL="$(url "$db")" npm run migrate 2>&1 | node -e '
    const t0=Date.now();let last=t0,lastLine="";require("readline").createInterface({input:process.stdin}).on("line",l=>{const n=Date.now();
    if(/^(applying|migrations complete|skip)/.test(l)){if(lastLine.startsWith("applying"))console.log("REH migrate '"$label"': "+lastLine.replace("applying: ","")+" took "+(n-last)+" ms");last=n;lastLine=l}
    if(/error|refus|outcome unknown/i.test(l))console.log("REH migrate '"$label"' output: "+l.slice(0,200))})'
  local rc=${PIPESTATUS[0]} t1; t1=$(date +%s%3N)
  sleep 1; kill -TERM $probe 2>/dev/null; wait $probe 2>/dev/null
  say "migrate $label: exit=$rc total=$((t1-t0)) ms (includes npm and node start-up)"
  say "lock waits during $label: $(cat /tmp/probe.out 2>/dev/null)"
  [ "$rc" = 0 ] || fail "migration $label exited $rc"
}
suites() { # suites DB "list" : rehearsal-only suite credentials, relay at this commit, each suite present here
  local db="$1" list="$2"
  eval "$(rh tokens "$db" TOKEN_A:claude-a:claude TOKEN_B:claude-b:claude TOKEN_CODEX:codex-gpt:gpt)"
  start_relay "$db" || return
  for t in $list; do
    if [ ! -f "dist/scripts/$t.js" ]; then say "suite $t: not present at this commit"; continue; fi
    DATABASE_URL="$(url "$db")" RELAY_URL=http://localhost:3999/mcp RELAY_RACE_TEST=1 timeout 300 node "dist/scripts/$t.js" > "/tmp/$t.log" 2>&1; local rc=$?
    say "suite $t: exit=$rc ok=$(grep -c '^ok' /tmp/$t.log) fail=$(grep -c '^FAIL' /tmp/$t.log) last=\"$(tail -1 /tmp/$t.log | cut -c1-160)\""
    grep '^FAIL' "/tmp/$t.log" | head -10 | sed "s/^/REH suite $t /"
    [ $rc -ne 0 ] && fail "suite $t on $db"
  done
  stop_relay
  say "relay log error lines on $db: $(grep -ci 'error' /tmp/server.log)"
  grep -i 'error' /tmp/server.log | head -5 | cut -c1-200 | sed 's/^/REH server: /'
}
mcp() { DATABASE_URL="$(url "$1")" RELAY_URL=http://localhost:3999/mcp node ./.mcp.mjs "${@:2}" || FAILS=$((FAILS+1)); }
post_events() { # every event written after the restore got a unique seq above the restored maximum
  node -e '
  const pg=require("pg");(async()=>{const c=new pg.Client(process.argv[1]);await c.connect();
  const v=(await c.query(`select min(verified_at) t from drill_meta.verified`)).rows[0].t;
  const r=(await c.query(`select (select coalesce(max(seq),0) from events where created_at<=$1)::bigint oldmax, count(*)::int n, coalesce(min(seq),0)::bigint mn, count(*) filter (where seq is null)::int nulls, (count(seq)-count(distinct seq))::int dups from events where created_at>$1`,[v])).rows[0];
  const all=(await c.query(`select (count(seq)-count(distinct seq))::int dups from events`)).rows[0].dups;
  const ok=r.nulls===0&&r.dups===0&&all===0&&(r.n===0||Number(r.mn)>Number(r.oldmax));
  console.log(`REH ${ok?"ok  ":"FAIL"} events written on this database: ${r.n}, all above the restored max seq ${r.oldmax} (min new ${r.mn}), null=${r.nulls}, duplicate seq overall=${all}`);
  await c.end();process.exit(ok?0:1)})()' "$(url "$1")" || FAILS=$((FAILS+1))
}
compare() { # historical rows unchanged: fingerprints of the restored base vs DB
  local a b; a="$(rh fingerprint railway base | sed 's/.*\] //')"; b="$(rh fingerprint "$1" "$1" | sed 's/.*\] //')"
  if [ "$a" = "$b" ]; then say "ok   historical rows identical to the restored base ($1): $b"; else fail "historical rows differ on $1: base{$a} vs {$b}"; fi
}

case "$PHASE" in
pre)
  rh facts railway base
  rh fingerprint railway base
  ;;
r45)
  rh exists main && { say "ABORT: main already exists (r45 runs once)"; exit 1; }
  rh clone railway main
  migrate main "R4/R5 (006)" events
  rh facts main after-006; compare main
  rh clone main t_r45; suites t_r45 "acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest pgErrorTest migration006Test"
  post_events t_r45
  start_relay t_r45 && { eval "$(rh tokens t_r45 TOKEN_S:reh-smoke:other)"; mcp t_r45 smoke "$TOKEN_S"; stop_relay; }
  rh drop t_r45
  ;;
r45rb)
  # Application rollback: the production code on a post-006 database.
  rh clone main t_rb1; suites t_rb1 "acceptanceTest testNewTools concurrencyTest poolSaturationTest pgErrorTest"; post_events t_rb1; rh drop t_rb1
  # 006 schema reversal (owner-approval path, valid only before 009), then the production code.
  rh clone main t_rb2
  rh sql t_rb2 "begin; lock table events in access exclusive mode; drop trigger events_commit_order on events; drop function events_commit_order(); alter table events alter column seq set default nextval(pg_get_serial_sequence('events','seq')); delete from schema_migrations where filename = '006_events_commit_order.sql'; commit;"
  rh facts t_rb2 after-006-reversal
  suites t_rb2 "acceptanceTest testNewTools concurrencyTest poolSaturationTest pgErrorTest"; post_events t_rb2; rh drop t_rb2
  ;;
r6)
  migrate main "R6 (007, 009)" events,messages,agents
  rh facts main after-009; compare main
  rh clone main t_r6; suites t_r6 "acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest pgErrorTest r6Test r6ReviewTest migration006Test migration009Test"
  post_events t_r6; rh drop t_r6
  # Fixtures for the rollback phases, on their own clone of main (main itself stays untouched).
  rh clone main fx
  set -- $(rh firstProjects fx); P1="${1:-}"; P2="${2:-}"
  rh sql fx "insert into projects (project_id, name) values ('reh-p1','rehearsal p1'), ('reh-p2','rehearsal p2') on conflict do nothing"
  [ -n "$P1" ] || fail "no production project found"
  DATABASE_URL="$(url fx)" node dist/scripts/createAgent.js reh-r "Rehearsal restricted" gpt --scope restricted --grant "$P1:observe" --grant reh-p1:participate --label rehearsal > /tmp/reh-r.out 2>&1 \
    && say "provisioned restricted agent reh-r (observe on production project 1, participate on reh-p1)" || { fail "create-agent restricted"; sed 's/^/REH create-agent: /' /tmp/reh-r.out | grep -v -i token; }
  TOKEN_R="$(grep -oE '[A-Za-z0-9_-]{40,}' /tmp/reh-r.out | tail -1)"; rm -f /tmp/reh-r.out
  eval "$(rh tokens fx TOKEN_X:reh-a:other)"
  start_relay fx && {
    mcp fx boundary "$TOKEN_R" "$P1" "${P2:-reh-p2}"
    out="$(DATABASE_URL="$(url fx)" RELAY_URL=http://localhost:3999/mcp node ./.mcp.mjs crossKeySetup "$TOKEN_X" reh-p1 reh-p2)" || FAILS=$((FAILS+1))
    echo "$out" | grep -v '^REHKEY'; set -- $(echo "$out" | grep '^REHKEY' | cut -d' ' -f2-)
    rh stash fx keyids "$1 $2 $3"; rh stash fx token_r "$TOKEN_R"; rh stash fx token_x "$TOKEN_X"
    stop_relay; }
  rh facts fx fixtures
  ;;
r6rb)
  db="t_r6rb_$(echo "$SHA" | cut -c1-7)"; rh clone fx "$db"
  TOKEN_R="$(rh unstash "$db" token_r)"; TOKEN_X="$(rh unstash "$db" token_x)"; set -- $(rh unstash "$db" keyids); ID1="$1"; ID2="$2"; PEER="$3"
  # B8 prerequisite, before any code without R6 enforcement serves: revoke restricted bearer credentials.
  rh sql "$db" "update agent_credentials set revoked_at = now() where revoked_at is null and agent_id in (select agent_id from agents where scope = 'restricted')"
  start_relay "$db" && {
    mcp "$db" authFails "$TOKEN_R" "restricted agent after revocation, on code without R6"
    mcp "$db" authWorks "$TOKEN_X" "unrestricted agent"
    mcp "$db" crossKeyReplay "$TOKEN_X" reh-p1 reh-p2 "$ID1" "$ID2" "$PEER"
    stop_relay; }
  suites "$db" "acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest pgErrorTest"
  node -e '
  const pg=require("pg");(async()=>{const c=new pg.Client(process.argv[1]);await c.connect();
  const r=(await c.query(`select count(*) filter (where project_seq is null)::int nulls, (select count(*)::int from (select project_id,project_seq from events group by 1,2 having count(*)>1) d) dups from events`)).rows[0];
  console.log(`REH ${r.nulls===0&&r.dups===0?"ok  ":"FAIL"} old code on a 009 database: every event has a unique project_seq (null=${r.nulls}, dup=${r.dups})`);
  await c.end();process.exit(r.nulls===0&&r.dups===0?0:1)})()' "$(url "$db")" || FAILS=$((FAILS+1))
  post_events "$db"; rh drop "$db"
  ;;
oauth)
  migrate main "OAuth (008)" events,messages,agents
  rh facts main after-008; compare main
  rh clone main t_oa; suites t_oa "acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest pgErrorTest r6Test r6ReviewTest migration006Test migration009Test"
  post_events t_oa
  # Rollback prerequisite for going past R6: revoke-all. Seed one synthetic client, grant, code and pending
  # request (hashes of random values), revoke all, and check nothing is left live.
  rh sql t_oa "insert into oauth_clients (client_id, client_name, redirect_uris, metadata) values ('reh-client','rehearsal','[\"https://chatgpt.com/cb\"]','{}');
    insert into agents (agent_id, display_name, kind, scope) values ('reh-oauth','rehearsal oauth','gpt','restricted') on conflict do nothing;
    insert into oauth_grants (agent_id, client_id, scopes, resource) values ('reh-oauth','reh-client','{relay.read}','https://rehearsal.invalid/mcp');
    insert into oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge, resource, expires_at) values (md5(random()::text),'reh-client','reh-oauth','{relay.read}','https://chatgpt.com/cb','x','https://rehearsal.invalid/mcp', now() + interval '1 minute');
    insert into oauth_pending_requests (request_hash, client_id, redirect_uri, code_challenge, scopes, resource, expires_at) values (md5(random()::text),'reh-client','https://chatgpt.com/cb','x','{relay.read}','https://rehearsal.invalid/mcp', now() + interval '10 minutes');"
  DATABASE_URL="$(url t_oa)" node dist/scripts/oauthGrants.js revoke-all 2>&1 | grep -E '^revoked' | sed 's/^/REH oauth-grants: /'
  node -e '
  const pg=require("pg");(async()=>{const c=new pg.Client(process.argv[1]);await c.connect();
  const r=(await c.query(`select (select count(*) from oauth_grants where revoked_at is null)::int g, (select count(*) from oauth_codes where used_at is null and expires_at>now())::int k, (select count(*) from oauth_pending_requests where consumed_at is null and expires_at>now())::int p`)).rows[0];
  console.log(`REH ${r.g+r.k+r.p===0?"ok  ":"FAIL"} after revoke-all: live grants=${r.g}, live codes=${r.k}, live pending=${r.p}`);
  await c.end();process.exit(r.g+r.k+r.p===0?0:1)})()' "$(url t_oa)" || FAILS=$((FAILS+1))
  # OAuth cleanup (purgeExpired) at production size: no OAuth data yet, so this is a floor.
  for i in 1 2 3; do DATABASE_URL="$(url t_oa)" node --input-type=module -e '
    const {purgeExpired}=await import(process.cwd()+"/dist/oauth/provider.js");const {pool}=await import(process.cwd()+"/dist/db.js");
    const t0=process.hrtime.bigint();await purgeExpired();console.log("REH oauth cleanup (purgeExpired) run '$i': "+(Number(process.hrtime.bigint()-t0)/1e6).toFixed(1)+" ms");await pool.end()' 2>&1 | grep '^REH' || fail "purgeExpired run $i"; done
  rh drop t_oa
  ;;
oauthrb)
  rh clone main t_oarb; suites t_oarb "acceptanceTest testNewTools concurrencyTest raceTest poolSaturationTest pgErrorTest r6Test r6ReviewTest"
  post_events t_oarb; rh drop t_oarb
  ;;
final)
  rh clone main t_final
  eval "$(rh tokens t_final TOKEN_S:reh-smoke:other)"
  start_relay t_final && { mcp t_final smoke "$TOKEN_S"; mcp t_final oauthOff; stop_relay; }
  grep -q 'oauth enabled' /tmp/server.log && fail "relay reported OAuth enabled" || say "ok   relay log shows OAuth not enabled"
  post_events t_final
  rh facts t_final final; rh drop t_final
  ;;
teardown)
  for d in main fx t_r45 t_rb1 t_rb2 t_r6 t_oa t_oarb t_final t_r6rb_de00d8a t_r6rb_59310aa; do rh drop "$d"; done
  ;;
*) say "ABORT: unknown PHASE '$PHASE'"; exit 1;;
esac
say "DONE phase=$PHASE commit=$SHA failures=$FAILS"
[ "$FAILS" = 0 ]
