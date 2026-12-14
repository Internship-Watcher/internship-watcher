-- Independent of tracker state; the preferred feed source can change over time.
create table public.recommendation_dismissals (
  user_id uuid not null references auth.users(id) on delete cascade,
  identity text not null check (octet_length(identity) between 1 and 2000),
  primary key (user_id, identity)
);
alter table public.recommendation_dismissals enable row level security;
revoke all on public.recommendation_dismissals from public, anon, authenticated;
grant select, insert, delete on public.recommendation_dismissals to authenticated;
create policy own_dismissals on public.recommendation_dismissals for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
