alter table public.jobs
  add column workday_link_removed_at timestamptz;

-- The restricted laptop gets only open vanshb03 IDs and their Workday links.
create view public.workday_link_candidates with (security_barrier = true) as
select id, url
from public.jobs
where closed_at is null and source = 'vanshb03' and id like 'vanshb03:%'
  and url ~* '^https?://[a-z0-9.-]+[.]myworkdayjobs[.]com(:[0-9]+)?([/?#]|$)';

revoke all on public.workday_link_candidates from public, anon, authenticated, service_role, workday_laptop;
grant select on public.workday_link_candidates to workday_laptop;
