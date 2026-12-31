-- Bound how much one account can store. Apply between pipeline runs.
set local lock_timeout = '3s';

-- Site keys are 16 characters. Older hides use a posting identity, which stays well under 600 bytes.
alter table public.recommendation_dismissals
  add constraint recommendation_dismissals_identity_size check (octet_length(identity) <= 600) not valid;
alter table public.profiles
  add constraint profiles_display_name_size check (length(display_name) <= 200) not valid;

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, display_name, email)
  values (new.id,
          left(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'), 200),
          new.email);
  insert into public.user_preferences (user_id) values (new.id);
  return new;
end $$;

-- These run once per statement, after its rows are written, so a bulk write is counted once.
-- The lock makes parallel writes by one account wait, then count each other's committed rows.
create function public.limit_dismissals() returns trigger
language plpgsql security definer set search_path = '' as $$
declare account uuid;
begin
  for account in select distinct user_id from changed order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended('dismissals:' || account::text, 0));
    if (select count(*) from public.recommendation_dismissals where user_id = account) > 5000 then
      raise exception 'Too many hidden roles (limit 5000)' using errcode = '54000';
    end if;
  end loop;
  return null;
end $$;
create trigger recommendation_dismissals_limit after insert on public.recommendation_dismissals
  referencing new table as changed for each statement execute function public.limit_dismissals();

create function public.limit_tracked_jobs() returns trigger
language plpgsql security definer set search_path = '' as $$
declare account uuid;
begin
  for account in select distinct user_id from changed order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended('tracked_jobs:' || account::text, 0));
    if tg_op = 'INSERT' and (select count(*) from public.user_jobs where user_id = account) > 3000 then
      raise exception 'Too many tracked jobs (limit 3000)' using errcode = '54000';
    end if;
    if (select sum(octet_length(notes)) from public.user_jobs where user_id = account) > 5000000 then
      raise exception 'Too much text in notes (limit 5 MB)' using errcode = '54000';
    end if;
    -- The history rows for this statement already exist: row triggers run before statement triggers.
    delete from public.user_job_events where id in (
      select id from public.user_job_events where user_id = account
       order by at desc, id desc offset 10000);
  end loop;
  return null;
end $$;
-- A trigger that reads the changed rows can only cover one kind of change.
create trigger user_jobs_limit_insert after insert on public.user_jobs
  referencing new table as changed for each statement execute function public.limit_tracked_jobs();
create trigger user_jobs_limit_update after update on public.user_jobs
  referencing new table as changed for each statement execute function public.limit_tracked_jobs();

revoke all on function public.limit_dismissals(), public.limit_tracked_jobs()
  from public, anon, authenticated, service_role;

-- The limits above count rows after they are written, so a refused bulk edit still fills the disk until
-- vacuum runs. The site changes one row at a time: stop a user's request at the 11th, before writing it.
-- Runs as the caller, so the pipeline, migrations and account deletion are not limited.
create function public.reset_rows_per_request() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform set_config('intrn.rows_' || tg_table_name, '0', true);
  return null;
end $$;

create function public.limit_rows_per_request() returns trigger
language plpgsql set search_path = '' as $$
declare
  setting text := 'intrn.rows_' || tg_table_name;
  changed int := coalesce(nullif(current_setting(setting, true), ''), '0')::int + 1;
begin
  if changed > 10 then
    raise exception 'Too many changes in one request (limit 10)' using errcode = '54000';
  end if;
  perform set_config(setting, changed::text, true);
  return new;
end $$;

-- Row triggers run in name order, so "a_" puts the check ahead of the other work on each row.
create trigger a_reset_rows before insert or update on public.user_jobs
  for each statement when (current_user = 'authenticated') execute function public.reset_rows_per_request();
create trigger a_limit_rows before insert or update on public.user_jobs
  for each row when (current_user = 'authenticated') execute function public.limit_rows_per_request();
create trigger a_reset_rows before insert or update on public.recommendation_dismissals
  for each statement when (current_user = 'authenticated') execute function public.reset_rows_per_request();
create trigger a_limit_rows before insert or update on public.recommendation_dismissals
  for each row when (current_user = 'authenticated') execute function public.limit_rows_per_request();

revoke all on function public.reset_rows_per_request(), public.limit_rows_per_request()
  from public, anon, authenticated, service_role;
