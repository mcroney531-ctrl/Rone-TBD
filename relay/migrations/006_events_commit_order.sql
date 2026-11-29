-- R5: make events.seq a gap-free cursor (gaps in numbering allowed, missed
-- rows not). list_events pages by seq > since_seq, which is only safe if
-- seq order equals commit order. Plain nextval() doesn't give that: a
-- transaction can take seq 10, stay open, and commit after seq 11 has
-- already been read and passed by a tailer.
--
-- Fix: every insert into events takes one transaction-scoped advisory lock
-- before its seq is assigned, and holds it until commit or rollback. Postgres
-- makes a committing transaction visible before it releases its locks, so the
-- next writer can only allocate a higher seq once the lower one is visible.
--
-- This lives in a trigger, not in app code, so it covers every writer:
-- recordEvent, admin scripts, manual SQL. The column default is dropped so a
-- disabled trigger fails loudly (not-null violation) instead of silently
-- reintroducing the race.
--
-- Contract for writers: once a transaction inserts its first event it holds
-- this lock until commit, so it must not take any new row lock after that
-- point, or it can deadlock against another event writer. Every current
-- call site records its events as its final writes.

-- Preconditions. The lock only orders allocation if allocation itself is a
-- single global ascending counter that is already ahead of every stored seq.
-- A per-session cache (CACHE > 1) hands out values that skip the lock's
-- ordering; a sequence behind max(seq) would put new events behind cursors
-- that consumers have already passed. Refuse to migrate rather than guess.
--
-- Order matters. The table lock comes first and is held until this migration
-- commits (the runner wraps each file in one transaction), so no writer can
-- insert between the check and the trigger taking over. That includes a
-- writer that started before the migration and has not committed yet: LOCK
-- waits for it. Sequence maintenance (setval / ALTER SEQUENCE) is not blocked
-- by a table lock; it must not run during this migration (OPERATIONS.md).
lock table events in access exclusive mode;

do $$
declare
  seq_name text := pg_get_serial_sequence('events', 'seq');
  s record;
  max_seq bigint;
  cur_last bigint;
  cur_called boolean;
  next_val bigint;
  -- seq is serialized to clients as a JavaScript number: stay well inside 2^53.
  safe_limit constant bigint := 9007199254740991 - 1000000000;
begin
  if seq_name is null then
    raise exception 'events.seq has no owned sequence';
  end if;
  select * into s from pg_sequences
   where format('%I.%I', schemaname, sequencename)::regclass = seq_name::regclass;
  if s.increment_by <> 1 then
    raise exception 'events seq increment is %, expected 1', s.increment_by;
  end if;
  if s.cache_size <> 1 then
    raise exception 'events seq cache is %, expected 1', s.cache_size;
  end if;
  if s.cycle then
    raise exception 'events seq cycles; expected no cycle';
  end if;
  -- The sequence's own state, read without consuming a value. pg_sequences.last_value
  -- is null until the sequence has issued a value, and after setval(..., false); the
  -- relation always has last_value and is_called. Uncalled: the next value IS last_value.
  execute format('select last_value, is_called from %s', seq_name::regclass) into cur_last, cur_called;
  next_val := case when cur_called then cur_last + s.increment_by else cur_last end;
  select coalesce(max(seq), 0) into max_seq from events;
  if next_val <= max_seq then
    raise exception 'events seq next value % is not above stored max %', next_val, max_seq;
  end if;
  if next_val > safe_limit or max_seq > safe_limit then
    raise exception 'events seq % is too close to 2^53 for exact client cursors', greatest(next_val, max_seq);
  end if;
  if s.max_value < next_val + 1000000 then
    raise exception 'events seq max_value % leaves too little headroom above %', s.max_value, next_val;
  end if;
end;
$$;

create or replace function events_commit_order() returns trigger
language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext('agent_relay.events'));
  new.seq := nextval(pg_get_serial_sequence('events', 'seq'));
  return new;
end;
$$;

alter table events alter column seq drop default;

create trigger events_commit_order
  before insert on events
  for each row execute function events_commit_order();
