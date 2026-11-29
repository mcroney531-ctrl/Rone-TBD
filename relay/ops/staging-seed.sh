# Staging identity seed / rotation. Runs inside agent-relay-staging only. Takes token HASHES, never tokens.
set -u
echo "SEED start commit=${RAILWAY_GIT_COMMIT_SHA:-?} project=${RAILWAY_PROJECT_NAME:-?} env=${RAILWAY_ENVIRONMENT_NAME:-?}"
[ "${RAILWAY_PROJECT_NAME:-}" = "agent-relay-staging" ] || { echo "SEED ABORT: not staging project"; exit 1; }
case "$PG_ADMIN_URL" in *postgres.railway.internal*) ;; *) echo "SEED ABORT: unexpected host"; exit 1;; esac
export DATABASE_URL="$PG_ADMIN_URL"
node -e '
const pg=require("pg");(async()=>{const c=new pg.Client(process.env.DATABASE_URL);await c.connect();
const v=(await c.query("select current_setting($1) v, current_database() d, inet_server_addr()::text a",["server_version"])).rows[0];
const m=(await c.query("select count(*)::int n, max(filename) mx from schema_migrations")).rows[0];
const a=(await c.query("select count(*)::int n from agents")).rows[0];
console.log("SEED target server_version="+v.v+" db="+v.d+" addr="+v.a+" migrations="+m.n+" latest="+m.mx+" existing_agents="+a.n);
if (!/^18/.test(v.v)) { console.log("SEED ABORT not PG18"); process.exit(1) }
const sc=(await c.query("select 1 from information_schema.columns where table_name=$1 and column_name=$2",["agents","scope"])).rowCount;
if (!sc) { console.log("SEED ABORT staging db not migrated through 007"); process.exit(1) }
await c.query("begin");
if (!/^stg-[a-z0-9-]+:[0-9a-f]{64}(,stg-[a-z0-9-]+:[0-9a-f]{64})*$/.test(process.env.SEED_HASHES||"")) { console.log("SEED ABORT SEED_HASHES must be stg-<id>:<sha256> pairs"); process.exit(1) }
for (const e of process.env.SEED_HASHES.split(",")) { const [id,hash]=e.split(":");
  await c.query("insert into agents(agent_id,display_name,kind) values($1,$1,$2) on conflict do nothing",[id,"claude"]);
  const rv=await c.query("update agent_credentials set revoked_at=now() where agent_id=$1 and label=$2 and revoked_at is null and token_hash<>$3",[id,"staging-seed",hash]);
  if (rv.rowCount) console.log("SEED revoked "+rv.rowCount+" previous staging-seed credential(s) for "+id);
  await c.query("insert into agent_credentials(agent_id,token_hash,label) values($1,$2,$3) on conflict (token_hash) do nothing",[id,hash,"staging-seed"]);
  console.log("SEED agent "+id+" scope=all credential hash="+hash.slice(0,8)+"…") }
await c.query("insert into agents(agent_id,display_name,kind,scope) values($1,$1,$2,$3) on conflict do nothing",["stg-gpt","gpt","restricted"]);
await c.query("insert into projects(project_id,name) values($1,$2) on conflict do nothing",["fs-staging","Full Spectrum (staging)"]);
await c.query("insert into project_state(project_id) values($1) on conflict do nothing",["fs-staging"]);
await c.query("insert into agent_project_access(agent_id,project_id,access,granted_by) values($1,$2,$3,$4) on conflict do nothing",["stg-gpt","fs-staging","participate","staging-seed"]);
await c.query("commit");
const r=(await c.query("select agent_id,kind,scope,(select count(*) from agent_credentials k where k.agent_id=a.agent_id and revoked_at is null)::int creds from agents a order by agent_id")).rows;
console.log("SEED agents now: "+JSON.stringify(r));await c.end()})().catch(e=>{console.log("SEED ABORT "+e.message);process.exit(1)})'
echo "SEED DONE"; exit 0
