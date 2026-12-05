\set ON_ERROR_STOP 1
select 'PREAUDIT read_only=' || current_setting('default_transaction_read_only') || ' transaction_read_only=' || current_setting('transaction_read_only');
select 'PREAUDIT server ' || current_setting('server_version');
select 'PREAUDIT connected as ' || current_user || ' superuser=' || (select rolsuper from pg_roles where rolname = current_user) || ' database=' || current_database();
select 'PREAUDIT login role: ' || rolname || case when rolsuper then ' (superuser)' else '' end from pg_roles where rolcanlogin order by rolname;
select 'PREAUDIT non-superuser login roles other than relay_backup: ' || count(*) from pg_roles where rolcanlogin and not rolsuper and rolname <> 'relay_backup';
select 'PREAUDIT relay_backup exists: ' || exists (select 1 from pg_roles where rolname = 'relay_backup');
select 'PREAUDIT sessions: database=' || coalesce(datname, '-') || ' user=' || coalesce(usename, '-') || ' app=' || coalesce(nullif(application_name, ''), '-') || ' count=' || count(*)
  from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() group by datname, usename, application_name order by 1;
select 'PREAUDIT non-superuser sessions on this database: ' || count(*) from pg_stat_activity a join pg_roles r on r.rolname = a.usename where a.datname = current_database() and not r.rolsuper;
select 'PREAUDIT database ' || quote_ident(datname) || ' owner=' || pg_get_userbyid(datdba) || ' template=' || datistemplate || ' allowconn=' || datallowconn || ' acl=' || coalesce(datacl::text, 'default ' || acldefault('d', datdba)::text) from pg_database order by datname;
select 'PREAUDIT PUBLIC grants by a non-owner on other databases: ' || count(*) from pg_database d, aclexplode(d.datacl) a where d.datname <> current_database() and a.grantee = 0 and a.grantor <> d.datdba;
select 'PREAUDIT function ' || p.oid::regprocedure::text || ' owner=' || pg_get_userbyid(p.proowner) || ' acl=' || coalesce(p.proacl::text, 'default ' || acldefault('f', p.proowner)::text) from pg_proc p where p.oid in ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure, 'lo_from_bytea(oid,bytea)'::regprocedure) order by 1;
select 'PREAUDIT PUBLIC grants by a non-owner on large-object creators: ' || count(*) from pg_proc p, aclexplode(p.proacl) a where p.oid in ('lo_create(oid)'::regprocedure, 'lo_creat(integer)'::regprocedure, 'lo_from_bytea(oid,bytea)'::regprocedure) and a.grantee = 0 and a.grantor <> p.proowner;
select 'PREAUDIT large objects: ' || count(*) from pg_largeobject_metadata;
select 'PREAUDIT schema public owner=' || pg_get_userbyid(nspowner) || ' acl=' || coalesce(nspacl::text, 'default') from pg_namespace where nspname = 'public';
select 'PREAUDIT public tables by owner: ' || coalesce(string_agg(o || '=' || n, ', '), 'none') from (select pg_get_userbyid(c.relowner) o, count(*) n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind in ('r','p') group by 1) t;
select 'PREAUDIT schema_migrations: ' || coalesce((select string_agg(filename, ' ' order by filename) from schema_migrations), 'none') where to_regclass('public.schema_migrations') is not null;
select 'PREAUDIT END';
