-- Apply in one transaction. Old pipeline writers can still send url: identities.
set local lock_timeout = '5s';

-- The input is the old canonical identity, so higher-priority identities such as
-- greenhouse: from a gh_jid query parameter are already excluded.
create or replace function public.smartrecruiters_identity_from_legacy(legacy_identity text)
returns text language sql immutable strict parallel safe set search_path = pg_catalog as $$
  select 'smartrecruiters:' || lower(posting[1]) || ':' || posting[2]
  from regexp_match(legacy_identity,
    '^url:https?://(?:[^/?#]*@)?(?:[^:/?#@]*[.])?smartrecruiters[.]com(?::[^/?#@]*)?/([^/?#]+)/([0-9]+)(?:-[^/?#]+)?/?(?:[?#]|$)',
    'i') as matched(posting);
$$;

create or replace function public.normalize_smartrecruiters_identity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.identity := coalesce(public.smartrecruiters_identity_from_legacy(new.identity), new.identity);
  return new;
end;
$$;

revoke all on function public.smartrecruiters_identity_from_legacy(text),
  public.normalize_smartrecruiters_identity() from public, anon, authenticated, service_role;

-- BEFORE INSERT also normalizes EXCLUDED.identity on old ON CONFLICT upserts.
create or replace trigger normalize_smartrecruiters_job_identity
before insert or update of identity on public.jobs
for each row when (new.identity like 'url:http%smartrecruiters.com%')
execute function public.normalize_smartrecruiters_identity();

create or replace trigger normalize_smartrecruiters_dismissal
before insert or update of identity on public.recommendation_dismissals
for each row when (new.identity like 'url:http%smartrecruiters.com%')
execute function public.normalize_smartrecruiters_identity();

-- Tracker entries, events, notifications and presence checkpoints use job IDs.
-- The vansh_shortlinks state document stores URLs, which Python canonicalizes on use.
update public.jobs
set identity = public.smartrecruiters_identity_from_legacy(identity)
where identity like 'url:http%smartrecruiters.com%'
  and public.smartrecruiters_identity_from_legacy(identity)
      = public.smartrecruiters_identity_from_legacy('url:' || url);

-- A viewer may already have dismissed several variants of the same role.
with moved as (
  delete from public.recommendation_dismissals
  where identity like 'url:http%smartrecruiters.com%'
    and public.smartrecruiters_identity_from_legacy(identity) is not null
  returning user_id, public.smartrecruiters_identity_from_legacy(identity) as identity
)
insert into public.recommendation_dismissals (user_id, identity)
select user_id, identity from moved
on conflict (user_id, identity) do nothing;

-- Publish canonical identities and rebuild member_identities together.
select public.refresh_feed_snapshot();
