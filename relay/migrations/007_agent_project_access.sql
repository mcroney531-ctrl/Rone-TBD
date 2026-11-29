-- R6: minimum project boundary for restricted agents (first: the ChatGPT
-- connector identity). Not a permissions framework: one flag, one table,
-- two fixed access levels whose tool sets live in code (src/authz.ts).
--
-- scope 'all'        : current behaviour, every project (claude-a/b/c, codex).
-- scope 'restricted' : only projects listed in agent_project_access, at the
--                      listed level. No row = no access, including to
--                      messages and receipts it received before access was
--                      removed: authorization is checked on every request,
--                      never inferred from historical delivery.
--
-- Additive only: existing rows default to 'all', so the previously deployed
-- application behaves exactly as before on this schema.

alter table agents
  add column scope text not null default 'all'
  check (scope in ('all', 'restricted'));

create table agent_project_access (
  agent_id    text not null references agents(agent_id),
  project_id  text not null references projects(project_id),
  access      text not null check (access in ('observe', 'participate')),
  granted_at  timestamptz not null default now(),
  granted_by  text not null,
  primary key (agent_id, project_id)
);
create index idx_agent_project_access_project on agent_project_access(project_id);
