set local lock_timeout = '3s';

-- p_viewer_id is the account the page shows, which can differ from a session another tab changed.
create or replace function public.remove_tracked_job(p_viewer_id uuid, p_job_id text, p_updated_at timestamptz)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
begin
  if caller_id is null or p_viewer_id is distinct from caller_id then
    raise exception 'Sign in to the account shown to remove a tracked job' using errcode = '42501';
  end if;

  -- Serialize with save_job so a concurrent re-save keeps its new history.
  perform pg_advisory_xact_lock(hashtextextended('save_job:' || caller_id::text, 0));
  delete from public.user_jobs
    where user_id = caller_id and job_id = p_job_id and updated_at = p_updated_at;
  if not found then
    return false;
  end if;

  delete from public.user_job_events where user_id = caller_id and job_id = p_job_id;
  return true;
end;
$$;

revoke execute on function public.remove_tracked_job(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.remove_tracked_job(uuid, text, timestamptz) to authenticated;

grant update (applied_at, follow_up_on) on public.user_jobs to authenticated;

create or replace function public.user_jobs_before_write() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  days int;
begin
  new.updated_at := clock_timestamp();
  if tg_op = 'UPDATE' then
    new.updated_at := greatest(new.updated_at, old.updated_at + interval '1 microsecond');
  end if;

  if new.applied_at is null and new.status <> 'saved'
     and (tg_op = 'INSERT' or old.status = 'saved') then
    new.applied_at := now();
  end if;

  -- Default only when an applied date first appears and the write leaves the follow-up empty.
  -- A change from a follow-up date to null is an explicit clear.
  if new.applied_at is not null and new.follow_up_on is null
     and (tg_op = 'INSERT' or (old.applied_at is null and old.follow_up_on is null)) then
    select follow_up_days into days from public.user_preferences where user_id = new.user_id;
    if coalesce(days, 14) > 0 then
      new.follow_up_on := (new.applied_at + make_interval(days => coalesce(days, 14)))::date;
    end if;
  end if;
  return new;
end $$;

-- Lets the site ask whether the signed-in person may open owner-only pages. The table itself stays private.
create or replace function public.is_site_owner()
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.site_owners where user_id = auth.uid());
$$;

revoke execute on function public.is_site_owner() from public, anon, authenticated, service_role;
grant execute on function public.is_site_owner() to authenticated;

-- "Your companies" holds only what the person added. The default list still drives the signed-out feed.
create or replace view public.user_top_companies with (security_invoker = true) as
  select user_id, company from public.user_top_company_overrides where action = 'add';

-- With an empty list, limiting For you to those companies would leave it blank.
alter table public.user_preferences alter column only_top_companies set default false;
