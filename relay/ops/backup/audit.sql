-- Effective-privilege audit of one role in the current database. Run by the database owner with
--   psql -v role=relay_backup -v home=1|0
-- Prints one line per violation and nothing else; any output means the role is NOT acceptable.
-- has_*_privilege() report effective privileges: direct grants, grants to PUBLIC, and anything inherited
-- through role membership, so they cover what a planted or accidental grant would give the role.
\set ON_ERROR_STOP 1
with r as (select :'role'::regrole::oid as rid),
     v as (select current_setting('server_version_num')::int as num),
rels as (
  select n.nspname, c.relname, c.relkind, c.oid
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r','p','v','m','f') and n.nspname !~ '^pg_toast'
),
violations as (
  -- Any write privilege on any relation (tables, views, materialized views, foreign tables), in every
  -- schema including the system catalogs, at table or column level.
  select 'write privilege on relation ' || format('%I.%I', rels.nspname, rels.relname) as msg
  from rels, r
  where (has_table_privilege(r.rid, rels.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         or has_any_column_privilege(r.rid, rels.oid, 'INSERT,UPDATE,REFERENCES'))
    -- Postgres grants PUBLIC UPDATE on the pg_settings view by design: updating it is SET for the
    -- current session only, nothing persists. Every other relation counts, including the catalogs.
    and not (rels.nspname = 'pg_catalog' and rels.relname = 'pg_settings'
             and not has_table_privilege(r.rid, rels.oid, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
  union all
  select 'MAINTAIN privilege on relation ' || format('%I.%I', rels.nspname, rels.relname)
  from rels, r, v
  where v.num >= 170000 and has_table_privilege(r.rid, rels.oid, 'MAINTAIN')
  union all
  -- nextval/setval change sequence state persistently.
  select 'USAGE or UPDATE on sequence ' || format('%I.%I', n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace, r
  where c.relkind = 'S' and has_sequence_privilege(r.rid, c.oid, 'USAGE,UPDATE')
  union all
  select 'CREATE on schema ' || quote_ident(n.nspname)
  from pg_namespace n, r where has_schema_privilege(r.rid, n.oid, 'CREATE')
  union all
  select 'CREATE on database ' || quote_ident(current_database())
  from r where has_database_privilege(r.rid, current_database(), 'CREATE')
  union all
  -- A SECURITY DEFINER routine runs with its owner's rights: executable ones are indirect write paths.
  select 'can execute SECURITY DEFINER routine ' || p.oid::regprocedure::text
  from pg_proc p, r where p.prosecdef and has_function_privilege(r.rid, p.oid, 'EXECUTE')
  union all
  -- Large objects persist outside any table; these create them.
  select 'can execute large-object creator ' || f
  from unnest(array['lo_create(oid)', 'lo_creat(integer)', 'lo_from_bytea(oid,bytea)', 'lo_import(text)', 'lo_import(text,oid)']) f, r
  where has_function_privilege(r.rid, f::regprocedure, 'EXECUTE')
  union all
  select 'lo_compat_privileges is on: large-object privilege checks are disabled'
  where current_setting('lo_compat_privileges')::bool
  union all
  select 'owns or can write large object ' || l.oid::text
  from pg_largeobject_metadata l, r
  where l.lomowner = r.rid
     or exists (select 1 from aclexplode(l.lomacl) a where a.grantee in (r.rid, 0) and a.privilege_type = 'UPDATE')
  union all
  select 'can use foreign server ' || quote_ident(s.srvname)
  from pg_foreign_server s, r where has_server_privilege(r.rid, s.oid, 'USAGE')
  union all
  select 'owns ' || x.what
  from r, lateral (
    select 'relation ' || oid::regclass::text as what from pg_class where relowner = r.rid
    union all select 'schema ' || quote_ident(nspname) from pg_namespace where nspowner = r.rid
    union all select 'routine ' || oid::regprocedure::text from pg_proc where proowner = r.rid
    union all select 'type ' || oid::regtype::text from pg_type where typowner = r.rid
  ) x
  union all
  select 'default privilege other than SELECT: ' || a.privilege_type
  from pg_default_acl d, aclexplode(d.defaclacl) a, r
  where a.grantee = r.rid and a.privilege_type <> 'SELECT'
  union all
  -- In the relay's database, pg_dump needs every table and sequence in public.
  select 'cannot read ' || format('%I.%I', n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace, r
  where :home = 1 and n.nspname = 'public' and c.relkind in ('r','p','S')
    and not has_table_privilege(r.rid, c.oid, 'SELECT')
  union all
  -- Anywhere else, it must read nothing outside the system catalogs.
  select 'can read ' || format('%I.%I', rels.nspname, rels.relname) || ' in another database'
  from rels, r
  where :home = 0 and rels.nspname not in ('pg_catalog', 'information_schema')
    and (has_table_privilege(r.rid, rels.oid, 'SELECT') or has_any_column_privilege(r.rid, rels.oid, 'SELECT'))
)
select msg from violations order by msg;

-- Cluster-wide checks, reported once (from the relay's database):
-- persistent configuration grants (ALTER SYSTEM / SET on parameters, PostgreSQL 15+), role attributes,
-- memberships, and stored role settings other than the read-only default setup applies.
select (current_setting('server_version_num')::int >= 150000) as has_param_acl \gset
\if :has_param_acl
select 'parameter grant: ' || a.privilege_type || ' on ' || p.parname
         || case when a.grantee = 0 then ' (to PUBLIC)' else '' end
  from pg_parameter_acl p, aclexplode(p.paracl) a
 where :home = 1 and a.grantee in (:'role'::regrole::oid, 0)
 order by 1;
\endif
select 'role attribute: ' || v.name
  from pg_roles r, lateral (values ('superuser', r.rolsuper), ('createrole', r.rolcreaterole), ('createdb', r.rolcreatedb),
                                   ('replication', r.rolreplication), ('bypassrls', r.rolbypassrls)) v(name, is_set)
 where :home = 1 and r.rolname = :'role' and v.is_set
 order by 1;
select 'member of role ' || m.roleid::regrole::text
  from pg_auth_members m
 where :home = 1 and m.member = :'role'::regrole
 order by 1;
select 'role setting: ' || coalesce(quote_ident(d.datname), '(all databases)') || ' ' || array_to_string(s.setconfig, ',')
  from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase
 where :home = 1 and s.setrole = :'role'::regrole
   and not (s.setdatabase = 0 and s.setconfig = array['default_transaction_read_only=on'])
 order by 1;
