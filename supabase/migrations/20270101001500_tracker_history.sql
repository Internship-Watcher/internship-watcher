-- Unsaving a job removes its history too, and the full job list gets longer to load. Apply between pipeline runs.
set local lock_timeout = '3s';

-- A leftover history came back when the job was saved again, and kept old-job cleanup from ever removing it.
create function public.delete_job_history() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.user_job_events e using removed r where e.user_id = r.user_id and e.job_id = r.job_id;
  return null;
end $$;
create trigger user_jobs_delete_history after delete on public.user_jobs
  referencing old table as removed for each statement execute function public.delete_job_history();
revoke all on function public.delete_job_history() from public, anon, authenticated, service_role;

delete from public.user_job_events e
 where not exists (select from public.user_jobs u where u.user_id = e.user_id and u.job_id = e.job_id);

-- Supabase stops a signed-out request after 3 seconds. A starting server reads the whole list at once, which
-- could take longer in peak season. The site gives up after 10. Replacing this function drops the setting.
alter function public.read_feed_changes(bigint) set statement_timeout = '10s';
