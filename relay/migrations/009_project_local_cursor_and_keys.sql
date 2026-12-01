-- 009: R6 review fixes B2 and B5. Additive for readers; see OPERATIONS.md for locks.
--
-- B2. events.seq comes from one global sequence, so a restricted reader could see gaps
-- that reveal activity in projects it can't access. project_seq is a per-project,
-- gap-free cursor, assigned by the same commit-order trigger under the same global
-- advisory lock, so it inherits the ordering guarantee: a writer can only take
-- project_seq N+1 once N is committed and visible. Restricted callers page by
-- project_seq; unrestricted callers keep the global seq contract unchanged.
--
-- B5. Message idempotency keys were unique per agent across all projects, so reusing
-- a key revealed whether it had been used in a project the caller can no longer see.
-- Keys become unique per (agent, project). Every existing row stays unique under the
-- new constraint (the old one was stricter), so a retry of any historical key in its
-- own project still replays. Handoff keys stay per agent: restricted agents can't
-- publish handoffs, so there is no restricted oracle there.

-- Lock order matches the application's: a send writes messages first and events last
-- ("insert events last", OPERATIONS.md). Taking messages first means a send already in
-- flight finishes before this proceeds, instead of the two deadlocking (one aborted).
-- ACCESS EXCLUSIVE from the start, the level the constraint swap below needs: taking a
-- weaker lock and upgrading later would let a reader slip in between and deadlock with the
-- upgrade. Both locks are held until this commits.
lock table messages in access exclusive mode;
-- Excludes every event writer and reader, so the backfill and the new trigger see one
-- consistent table.
lock table events in access exclusive mode;

alter table events add column project_seq bigint;

update events e
   set project_seq = x.rn
  from (select event_id, row_number() over (partition by project_id order by seq) as rn from events) x
 where x.event_id = e.event_id;

alter table events alter column project_seq set not null;
create unique index events_project_cursor on events (project_id, project_seq);

create or replace function events_commit_order() returns trigger
language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext('agent_relay.events'));
  new.seq := nextval(pg_get_serial_sequence('events', 'seq'));
  -- Under the lock every earlier event writer has committed, so this read sees them all.
  new.project_seq := coalesce((select max(project_seq) from events where project_id = new.project_id), 0) + 1;
  return new;
end;
$$;

alter table messages drop constraint messages_from_agent_id_idempotency_key_key;
alter table messages add constraint messages_agent_project_idempotency_key unique (from_agent_id, project_id, idempotency_key);
