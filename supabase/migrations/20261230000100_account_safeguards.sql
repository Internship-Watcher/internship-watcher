-- Apply in one transaction between pipeline runs.
set local lock_timeout = '3s';

-- Reset the browser roles' table grants, including the Supabase defaults.
-- The profile and preference column-specific UPDATE grants are kept.
revoke all on public.profiles, public.user_preferences, public.user_jobs,
  public.user_job_events, public.user_top_company_overrides, public.user_top_companies,
  public.recommendation_dismissals, public.notifications, public.site_owners
from public, anon, authenticated;
revoke all on sequence public.user_job_events_id_seq from public, anon, authenticated;

grant select on public.profiles, public.user_preferences, public.user_jobs,
  public.user_job_events, public.user_top_companies to authenticated;
grant update (display_name, notify_dm, notify_email) on public.profiles to authenticated;
grant update (roles, locations, terms, exclude_roles, categories, keep_unknown_terms,
              only_top_companies, follow_up_days) on public.user_preferences to authenticated;
grant insert (user_id, job_id, status), update (status, notes), delete on public.user_jobs to authenticated;
grant select, insert, update, delete on public.user_top_company_overrides to authenticated;
grant select, insert, delete on public.recommendation_dismissals to authenticated;

-- A distinct name lets PostgREST resolve both versions during rollout.
create or replace function public.save_job_for_viewer(p_job_id text, p_status text, p_viewer_id uuid)
returns table (job_id text, updated_at timestamptz, status text)
language plpgsql security invoker set search_path = '' as $$
begin
  if p_viewer_id is null or p_viewer_id is distinct from auth.uid() then
    raise exception 'The signed-in account changed. Refresh before saving.' using errcode = '42501';
  end if;
  return query select * from public.save_job(p_job_id, p_status);
end;
$$;
revoke all on function public.save_job_for_viewer(text, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.save_job_for_viewer(text, text, uuid) to authenticated;

create or replace function public.limit_top_company_overrides() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Wait before counting so the next statement sees the prior committed insert.
  perform pg_advisory_xact_lock(hashtextextended('top_company_overrides:' || new.user_id::text, 0));
  if not exists (select from public.user_top_company_overrides where user_id = new.user_id and company = new.company)
     and (select count(*) from public.user_top_company_overrides where user_id = new.user_id) >= 500 then
    raise exception 'Too many top-company changes (limit 500)' using errcode = '54000';
  end if;
  return new;
end $$;

create or replace function public.handle_new_identity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if (old.provider, old.user_id, old.provider_id) is not distinct from (new.provider, new.user_id, new.provider_id) then
      return new;
    end if;
  end if;

  if tg_op in ('DELETE', 'UPDATE') and old.provider = 'discord' then
    update public.profiles set discord_user_id = null
     where user_id = old.user_id and discord_user_id = old.provider_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.provider = 'discord' then
    update public.profiles set discord_user_id = new.provider_id where user_id = new.user_id;
  end if;
  return null;
end $$;
create or replace trigger on_auth_identity_created
  after insert or update of user_id, provider, provider_id or delete on auth.identities
  for each row execute function public.handle_new_identity();

-- Only clear invalid cached links. Installing the trigger first also blocks
-- identity writes until this reconciliation and the migration commit together.
update public.profiles p set discord_user_id = null
where p.discord_user_id is not null and not exists (
  select from auth.identities i
  where i.provider = 'discord' and i.user_id = p.user_id and i.provider_id = p.discord_user_id
);
