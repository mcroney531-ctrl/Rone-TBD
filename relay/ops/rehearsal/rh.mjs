// Production-data migration rehearsal helpers. Runs from the relay directory of a candidate build
// (so "pg" and the MCP SDK resolve). Every database touched is on the rehearsal server only; rehearse.sh
// guards that before calling anything here. Output carries counts, timings and hashes, never row content.
import pg from "pg";
import { randomBytes, createHash } from "node:crypto";

const ADMIN = process.env.PG_ADMIN_URL;
const base = ADMIN.replace(/\/[^/?]*(\?.*)?$/, "");
const q = (s) => s.replace(/[^a-z0-9_]/g, "");
export const dbUrl = (name) => `${base}/${q(name)}${ADMIN.includes("?") ? ADMIN.slice(ADMIN.indexOf("?")) : ""}`;
const log = (...a) => console.log("REH", ...a);
async function withClient(url, fn) { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return await fn(c); } finally { await c.end(); } }

const cmds = {
  // Refuses unless this is a Postgres 18 server whose base database `railway` is a verified drill restore.
  async guard() {
    return withClient(dbUrl("railway"), async (c) => {
      const v = (await c.query(`select current_setting('server_version') v, current_setting('server_version_num')::int n`)).rows[0];
      const m = (await c.query(`select to_regclass('drill_meta.verified') is not null ok`)).rows[0].ok
        ? (await c.query(`select count(*)::int n from drill_meta.verified`)).rows[0].n : 0;
      const creds = (await c.query(`select count(*)::int n from agent_credentials`)).rows[0].n;
      log(`guard server=${v.v} drill_marker_rows=${m} base_credentials=${creds}`);
      if (Math.floor(v.n / 10000) !== 18 && process.env.REH_LOCAL !== "1") { log("ABORT: not Postgres 18"); process.exit(1); }
      if (m < 1) { log("ABORT: base database is not a verified drill-mode restore"); process.exit(1); }
      if (creds !== 0) { log("ABORT: base database holds credentials"); process.exit(1); }
    });
  },
  async clone(src, dst) {
    await withClient(ADMIN, async (c) => {
      await c.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [q(src)]);
      await c.query(`drop database if exists ${q(dst)} with (force)`);
      const t0 = Date.now();
      await c.query(`create database ${q(dst)} template ${q(src)}`);
      log(`clone ${q(src)} -> ${q(dst)} in ${Date.now() - t0} ms`);
    });
  },
  async drop(name) { await withClient(ADMIN, (c) => c.query(`drop database if exists ${q(name)} with (force)`)); log(`dropped ${q(name)}`); },
  async exists(name) { const n = await withClient(ADMIN, async (c) => (await c.query(`select count(*)::int n from pg_database where datname = $1`, [q(name)])).rows[0].n); process.exit(n ? 0 : 1); },

  // State of one database: migrations, counts, sequence state, cursor checks and content fingerprints.
  async facts(name, tag) {
    await withClient(dbUrl(name), async (c) => {
      const has = async (t, col) => (await c.query(`select count(*)::int n from information_schema.columns where table_schema='public' and table_name=$1 and ($2::text is null or column_name=$2)`, [t, col ?? null])).rows[0].n > 0;
      const mig = (await c.query(`select string_agg(left(filename,3), ' ' order by filename) s from schema_migrations`)).rows[0].s;
      const tables = (await c.query(`select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') order by 1`)).rows.map((r) => r.relname);
      const counts = [];
      for (const t of tables) counts.push(`${t}=${(await c.query(`select count(*)::int n from public.${t}`)).rows[0].n}`);
      log(`facts[${tag}] db=${q(name)} migrations=${mig}`);
      log(`facts[${tag}] counts ${counts.join(" ")}`);
      const s = (await c.query(`select increment_by, cache_size, cycle, max_value from pg_sequences where sequencename='events_seq_seq'`)).rows[0];
      const lv = (await c.query(`select last_value, is_called from events_seq_seq`)).rows[0];
      const e = (await c.query(`select coalesce(max(seq),0)::bigint mx, count(*)::int n, count(*) filter (where seq is null)::int nulls, (count(seq)-count(distinct seq))::int dups from events`)).rows[0];
      const next = lv.is_called ? Number(lv.last_value) + Number(s.increment_by) : Number(lv.last_value);
      log(`facts[${tag}] seq increment=${s.increment_by} cache=${s.cache_size} cycle=${s.cycle} last_value=${lv.last_value} is_called=${lv.is_called} next=${next} max_seq=${e.mx} events=${e.n} null_seq=${e.nulls} dup_seq=${e.dups} next_above_max=${next > Number(e.mx)}`);
      const trig = (await c.query(`select count(*)::int n from pg_trigger where tgname='events_commit_order' and tgenabled <> 'D'`)).rows[0].n;
      const def = (await c.query(`select column_default d from information_schema.columns where table_name='events' and column_name='seq'`)).rows[0].d;
      log(`facts[${tag}] commit_order_trigger=${trig === 1} seq_default=${def === null ? "none" : "nextval"}`);
      if (await has("events", "project_seq")) {
        const p = (await c.query(`with x as (select project_id, project_seq, row_number() over (partition by project_id order by seq) rn from events)
          select count(*) filter (where project_seq is null)::int nulls, count(*) filter (where project_seq <> rn)::int out_of_order,
                 (select count(*)::int from (select project_id, project_seq from events group by 1,2 having count(*)>1) d) dups,
                 count(distinct project_id)::int projects from x`)).rows[0];
        log(`facts[${tag}] project_seq nulls=${p.nulls} dups=${p.dups} not_gapfree_in_seq_order=${p.out_of_order} projects=${p.projects}`);
      }
      const k = (await c.query(`select string_agg(conname, ',' order by conname) s from pg_constraint where conrelid='public.messages'::regclass and contype='u'`)).rows[0].s;
      const xr = (await c.query(`select count(*)::int n from (select from_agent_id, idempotency_key from messages group by 1,2 having count(distinct project_id) > 1) x`)).rows[0].n;
      log(`facts[${tag}] messages unique constraints=${k} keys_reused_across_projects=${xr}`);
      const tk = (await c.query(`select count(*)::int n from messages where idempotency_key in ('vslice-ping-1','vslice-pong-1','context-test-1','context-test-2','supersedes-test-1','supersedes-test-2')`)).rows[0].n;
      const ag = (await c.query(`select count(*)::int n, count(*) filter (where agent_id in ('claude-a','claude-b','codex-gpt'))::int suite_ids from agents`)).rows[0];
      log(`facts[${tag}] agents=${ag.n} (suite identities present: ${ag.suite_ids}) messages_with_suite_fixed_keys=${tk}`);
      if (await has("agents", "scope")) log(`facts[${tag}] agents by scope: ${(await c.query(`select string_agg(scope||'='||n, ' ') s from (select scope, count(*) n from agents group by 1) x`)).rows[0].s}`);
    });
  },

  // Content fingerprints of the historical rows (those in the base database). Equal fingerprints mean the
  // migrations neither changed nor lost any pre-existing row in the columns that existed before.
  async fingerprint(name, tag) {
    const fp = await withClient(dbUrl(name), async (c) => {
      const one = async (sql) => (await c.query(sql)).rows[0].h;
      return {
        events: await one(`select md5(coalesce(string_agg(concat_ws('|', event_id, seq, project_id, actor_agent_id, kind, payload::text, created_at::text), E'\\n' order by seq), '')) h from events where created_at <= (select min(verified_at) from drill_meta.verified)`),
        messages: await one(`select md5(coalesce(string_agg(concat_ws('|', message_id, from_agent_id, to_agent_id, project_id, thread_id, idempotency_key, request_hash, body::text, created_at::text), E'\\n' order by message_id), '')) h from messages where created_at <= (select min(verified_at) from drill_meta.verified)`),
        agents: await one(`select md5(coalesce(string_agg(concat_ws('|', agent_id, display_name, kind, created_at::text), E'\\n' order by agent_id), '')) h from agents where created_at <= (select min(verified_at) from drill_meta.verified)`),
      };
    });
    log(`fingerprint[${tag}] events=${fp.events} messages=${fp.messages} agents=${fp.agents}`);
  },

  // Samples how long a trivial read on each table waits while a migration runs. The longest wait
  // is the time traffic would queue behind the migration's locks (within the sampling interval).
  async probe(name, tables, outFile) {
    const list = tables.split(",");
    const stats = Object.fromEntries(list.map((t) => [t, { max: 0, n: 0, sum: 0 }]));
    let stop = false; process.on("SIGTERM", () => { stop = true; });
    const loops = list.map(async (t) => {
      const c = new pg.Client({ connectionString: dbUrl(name) }); await c.connect();
      while (!stop) {
        const t0 = process.hrtime.bigint();
        try { await c.query(`select 1 from public.${q(t)} limit 1`); } catch { /* table may not exist yet */ }
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        const s = stats[t]; s.n++; s.sum += ms; if (ms > s.max) s.max = ms;
        await new Promise((r) => setTimeout(r, 2));
      }
      await c.end();
    });
    await Promise.all(loops);
    const out = list.map((t) => `${t}: max_wait=${stats[t].max.toFixed(1)}ms samples=${stats[t].n} mean=${(stats[t].sum / Math.max(1, stats[t].n)).toFixed(2)}ms`).join("; ");
    (await import("node:fs")).writeFileSync(outFile, out + "\n");
  },

  // Rehearsal-only credentials for the given agents: hashes into the database, tokens to stdout as
  // shell exports (eval'd by rehearse.sh, never logged). Creates missing agents with scope 'all'.
  async tokens(name, ...pairs) {
    await withClient(dbUrl(name), async (c) => {
      for (const p of pairs) {
        const [v, id, kind] = p.split(":");
        const t = randomBytes(32).toString("base64url");
        await c.query(`insert into agents(agent_id, display_name, kind) values ($1, $1, $2) on conflict do nothing`, [id, kind]);
        await c.query(`insert into agent_credentials(agent_id, token_hash, label) values ($1, $2, 'rehearsal')`, [id, createHash("sha256").update(t).digest("hex")]);
        console.log(`export ${v}=${t}`);
      }
    });
  },
  async sql(name, statement) { await withClient(dbUrl(name), async (c) => { const r = [].concat(await c.query(statement)); log(`sql on ${q(name)}: ${r.map((x) => x.command + (x.rowCount ? " " + x.rowCount : "")).join(", ")}`); }); },
  async stash(name, key, value) { await withClient(dbUrl(name), async (c) => { await c.query(`create schema if not exists rehearsal; create table if not exists rehearsal.kv (k text primary key, v text not null)`); await c.query(`insert into rehearsal.kv values ($1,$2) on conflict (k) do update set v = excluded.v`, [key, value]); }); },
  async unstash(name, key) { await withClient(dbUrl(name), async (c) => { console.log((await c.query(`select v from rehearsal.kv where k = $1`, [key])).rows[0]?.v ?? ""); }); },
  async firstProjects(name) { await withClient(dbUrl(name), async (c) => { console.log((await c.query(`select string_agg(project_id, ' ' order by created_at) s from (select project_id, created_at from projects where project_id not like 'reh-%' order by created_at limit 2) x`)).rows[0].s ?? ""); }); },
};

const [cmd, ...args] = process.argv.slice(2);
if (!cmds[cmd]) { console.error("unknown command " + cmd); process.exit(2); }
cmds[cmd](...args).catch((e) => { log(`ERROR in ${cmd}: ${e.message}`); process.exit(1); });
