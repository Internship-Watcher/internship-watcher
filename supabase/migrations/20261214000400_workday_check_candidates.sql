-- Expose only open direct-Workday IDs, never job/user rows, to the laptop.
-- Owner-executed view intentionally reads jobs through its owner's permissions.
create view public.workday_check_candidates with (security_barrier = true) as
select split_part(id, ':', 2) as board, id
from public.jobs
where closed_at is null and id like 'workday:%:/job/%';

revoke all on public.workday_check_candidates from public, anon, authenticated;
grant select on public.workday_check_candidates to workday_laptop;
-- No INSERT/UPDATE/DELETE on this view or public.jobs is granted to the laptop.
