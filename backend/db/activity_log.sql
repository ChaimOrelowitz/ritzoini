-- Activity log — chronological record of Co-Sign and session-locking activity,
-- shown on the admin-only Activity page. Written by utils/activityLog.js.
-- Apply by hand in the Supabase SQL editor. Safe to re-run.

create table if not exists activity_log (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  user_id     uuid,          -- null = automatic (Zoho sync, backfilled pull)
  user_email  text,
  area        text not null, -- 'cosign' | 'locking'
  action      text not null, -- pull | review_batch | sign | reopen | lock | unlock |
                             -- ready_to_lock | unready_to_lock | zoho_ready | zoho_locked
  summary     text not null,
  details     jsonb not null default '{}'::jsonb
);

create index if not exists activity_log_at_idx   on activity_log (at desc);
create index if not exists activity_log_user_idx on activity_log (user_email, at desc);

-- Service-role key only (the backend); no client reads it directly.
alter table activity_log enable row level security;

-- One-time backfill from what is already recorded, so the page has history from
-- day one. Runs only while the table is empty. Grouped per person per minute,
-- the way the live log groups one click's batch into one entry.
do $$
begin
  if exists (select 1 from activity_log) then return; end if;

  -- Signed / reopened notes (recorded per note in ps_notes.ai_flags.human_review).
  insert into activity_log (at, user_id, user_email, area, action, summary, details)
  select min(t.at), p.id, t.by, 'cosign',
         case when t.final = 'reopened' then 'reopen' else 'sign' end,
         case when t.final = 'reopened' then 'Reopened ' else 'Signed ' end
           || count(*) || ' note' || case when count(*) = 1 then '' else 's' end,
         jsonb_build_object('backfilled', true, 'notes', jsonb_agg(jsonb_build_object(
           'eid', t.eid, 'patient', t.patient_name, 'peer', t.peer_name,
           'visit_date', t.visit_date, 'reason', t.reopen_reason) order by t.at))
  from (
    select n.eid, n.patient_name, n.peer_name, n.visit_date, n.reopen_reason,
           n.ai_flags->'human_review'->>'by'    as by,
           n.ai_flags->'human_review'->>'final' as final,
           (n.ai_flags->'human_review'->>'at')::timestamptz as at
    from ps_notes n
    where n.ai_flags->'human_review' is not null
  ) t
  left join profiles p on p.email = t.by
  group by t.by, p.id, t.final, date_trunc('minute', t.at);

  -- Notes pulled in (ps_notes.ingested_at). Who pulled isn't recorded.
  insert into activity_log (at, area, action, summary, details)
  select min(ingested_at), 'cosign', 'pull',
         'Pulled ' || count(*) || ' new note' || case when count(*) = 1 then '' else 's' end
           || ' (who pulled isn''t known for entries before the log existed)',
         jsonb_build_object('backfilled', true, 'new', count(*))
  from ps_notes
  where ingested_at is not null and version = 1
  group by date_trunc('minute', ingested_at);

  -- Sessions locked by a person (sessions.locked_by).
  insert into activity_log (at, user_id, user_email, area, action, summary, details)
  select min(s.locked_at), s.locked_by, p.email, 'locking', 'lock',
         'Locked ' || count(*) || ' session' || case when count(*) = 1 then '' else 's' end,
         jsonb_build_object('backfilled', true, 'sessions', jsonb_agg(jsonb_build_object(
           'session_id', s.id, 'group', coalesce(g.group_name, g.internal_name),
           'session_date', coalesce(s.session_date, s.scheduled_date)) order by s.locked_at))
  from sessions s
  left join groups g on g.id = s.group_id
  left join profiles p on p.id = s.locked_by
  where s.locked_at is not null and s.locked_by is not null
  group by s.locked_by, p.email, date_trunc('minute', s.locked_at);

  -- Sessions the Zoho sync marked Locked (no locked_by: it came from Zoho).
  insert into activity_log (at, area, action, summary, details)
  select min(s.locked_at), 'locking', 'zoho_locked',
         'Zoho sync: ' || count(*) || ' session' || case when count(*) = 1 then '' else 's' end
           || ' locked in Zoho',
         jsonb_build_object('backfilled', true, 'sessions', jsonb_agg(jsonb_build_object(
           'session_id', s.id, 'group', coalesce(g.group_name, g.internal_name),
           'session_date', coalesce(s.session_date, s.scheduled_date)) order by s.locked_at))
  from sessions s
  left join groups g on g.id = s.group_id
  where s.locked_at is not null and s.locked_by is null
  group by date_trunc('minute', s.locked_at);

  -- Sessions marked Ready to Lock (from Zoho's Approved_notes flag).
  insert into activity_log (at, area, action, summary, details)
  select min(s.ready_to_lock_at), 'locking', 'zoho_ready',
         'Zoho sync: ' || count(*) || ' session' || case when count(*) = 1 then '' else 's' end
           || ' approved in Zoho → Ready to Lock',
         jsonb_build_object('backfilled', true, 'sessions', jsonb_agg(jsonb_build_object(
           'session_id', s.id, 'group', coalesce(g.group_name, g.internal_name),
           'session_date', coalesce(s.session_date, s.scheduled_date)) order by s.ready_to_lock_at))
  from sessions s
  left join groups g on g.id = s.group_id
  where s.ready_to_lock_at is not null
  group by date_trunc('minute', s.ready_to_lock_at);
end $$;
