set local lock_timeout = '3s';

create function public.remove_tracked_job(p_job_id text, p_updated_at timestamptz)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
begin
  if caller_id is null then
    raise exception 'Sign in to remove a tracked job' using errcode = '42501';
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

revoke execute on function public.remove_tracked_job(text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.remove_tracked_job(text, timestamptz) to authenticated;
