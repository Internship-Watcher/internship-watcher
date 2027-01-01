-- A board that suddenly loses most of its jobs waits four days before closing them. Apply between pipeline runs.
create or replace procedure public.close_missing_board_jobs(
    complete_boards text[], seen_ids text[], runner_at timestamptz, laptop_at timestamptz,
    present_ids text[], live_ids text[], empty_boards text[]
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
    checkpoint_keys text[];
begin
    select array_agg('missing-board:' || board) into checkpoint_keys
    from (
        select unnest(complete_boards) as board
        union
        select array_to_string((string_to_array(id, ':'))[:2], ':')
        from unnest(present_ids) as present(id)
    ) as boards;

    -- Match the Workday upsert's checkpoint-before-jobs lock order. Read the
    -- checkpoints and jobs in a new statement after any lock wait.
    insert into public.state_docs (name, kind, value)
    select name, 'value', '{}'::jsonb
    from unnest(checkpoint_keys) as keys(name)
    order by name
    on conflict do nothing;

    perform name from public.state_docs
    where name = any(checkpoint_keys)
    order by name for update;

    if cardinality(live_ids) > 0 and laptop_at is not null then
        update public.jobs set last_seen = laptop_at
        where source = 'workday' and id = any(live_ids)
          and closed_at is null and last_seen < laptop_at;
    end if;

    with scans as (
        select name, substring(name from length('missing-board:') + 1) as board, value,
               case when name like 'missing-board:workday:%' then laptop_at end as observed_laptop
        from public.state_docs
        where name = any(checkpoint_keys)
    ), timed as (
        select *, extract(epoch from coalesce(observed_laptop, runner_at))::double precision as stamp
        from scans
    ), current_boards as materialized (
        select name, board, stamp, observed_laptop is not null as laptop,
               board = any(complete_boards) as complete, board = any(empty_boards) as empty,
               length(board) - length(replace(board, ':', '')) + 1 as depth,
               case when coalesce((value->>'laptop')::boolean, false) = (observed_laptop is not null)
                    then value else '{}'::jsonb end as prior
        from timed
        where coalesce((value->>'checked_at')::double precision, 0) < stamp
    ), confirmed as materialized (
        select id, array_to_string((string_to_array(id, ':'))[:2], ':') as board
        from unnest(present_ids) as present(id)
    ), open_jobs as materialized (
        select job.id, job.last_seen, string_to_array(job.id, ':') as parts, seen.id is not null as seen
        from public.jobs as job
        left join (select distinct id from unnest(seen_ids) as ids(id)) as seen on seen.id = job.id
        where job.closed_at is null
    ), absent as materialized (
        select board.name, board.stamp, board.laptop, board.empty, board.prior,
               job.id, job.last_seen,
               extract(epoch from job.last_seen)::double precision as sighting,
               confirmed.id is not null as present
        from open_jobs as job
        cross join (select distinct depth from current_boards where complete) as depths
        join current_boards as board
          on board.complete and board.depth = depths.depth
         and array_to_string(job.parts[1:depths.depth], ':') = board.board
        left join confirmed on confirmed.board = board.board and confirmed.id = job.id
        where not job.seen and cardinality(job.parts) > depths.depth and (board.empty or confirmed.id is null)
    ), empty_timers as (
        -- A board missing at least 10 jobs and more than half of its open ones may have sent
        -- only part of its list, so it waits as long as an empty board.
        select absent.name, coalesce((prior->>'empty_since')::double precision, stamp) as since
        from absent join current_boards as board using (name, prior, stamp)
        group by absent.name, prior, stamp, board.board, board.depth
        having bool_or(absent.empty) or case when count(*) filter (where not present) >= 10 then
            count(*) filter (where not present) > (
                select count(*) from open_jobs as job
                where job.seen and array_to_string(job.parts[1:board.depth], ':') = board.board) end
    ), timers as (
        select absent.*,
               -- A laptop timer is tied to the runner sighting that started it.
               case when laptop then
                   case when (prior->'missing'->id->>'last_seen')::double precision = sighting
                        then (prior->'missing'->id->>'since')::double precision else stamp end
               when sighting > runner_timer.since then stamp
               else coalesce(runner_timer.since, stamp)
               end as since
        from absent
        cross join lateral (
            -- A checkpoint without a laptop flag can still contain a structured timer.
            select case
                when jsonb_typeof(prior->'missing'->id) = 'number'
                    then (prior->'missing'->>id)::double precision
                when jsonb_typeof(prior->'missing'->id->'since') = 'number'
                    then (prior->'missing'->id->>'since')::double precision
            end as since
        ) as runner_timer
        where not present
    ), resolved as materialized (
        -- A timer started in this scan cannot itself satisfy the one-day wait.
        -- An empty or mostly missing board must also satisfy the four-day wait.
        select timers.*,
               (empty_timers.since is null or stamp - empty_timers.since >= 345600)
                   and stamp - timers.since >= 86400 as should_close
        from timers left join empty_timers using (name)
    ), closed as (
        update public.jobs as job
        set closed_at = case when candidate.laptop then laptop_at else runner_at end
        from resolved as candidate
        -- These predicates are rechecked if a concurrent sighting updated the row.
        where candidate.should_close and job.id = candidate.id and job.closed_at is null
          and ((candidate.laptop and job.last_seen = candidate.last_seen)
               or (not candidate.laptop and job.last_seen <= runner_at))
    ), pending as (
        select name, jsonb_object_agg(id, case when laptop then jsonb_build_object('since', since, 'last_seen', sighting)
                                               else to_jsonb(since) end) as missing
        from resolved where not should_close
        group by name
    ), checkpoints as (
        select board.name,
               jsonb_build_object('checked_at', board.stamp, 'missing',
                   case when board.complete then coalesce(pending.missing, '{}'::jsonb)
                   else coalesce(board.prior->'missing', '{}'::jsonb) - array(
                       select id from confirmed where confirmed.board = board.board
                   ) end)
               || case when board.laptop then '{"laptop":true}'::jsonb else '{}'::jsonb end
               || coalesce(
                   case when board.complete then
                       case when empty_timers.since is not null
                            then jsonb_build_object('empty_since', empty_timers.since) end
                   else case when board.prior->>'empty_since' is not null
                             then jsonb_build_object('empty_since', board.prior->'empty_since') end end,
                   '{}'::jsonb) as value
        from current_boards as board
        left join pending using (name)
        left join empty_timers using (name)
    )
    update public.state_docs as state set value = checkpoints.value, updated_at = now()
    from checkpoints where state.name = checkpoints.name;
end;
$$;
