-- One atomically replaced, public-only index. Never store user preferences or tracker data here.
create table public.posting_snapshot (
  id boolean primary key default true check (id),
  generated_ms bigint not null check (generated_ms > 0),
  payload jsonb not null check (
    jsonb_typeof(payload) = 'object' and payload ?& array['posting','simplify','vanshb03']
    and octet_length(payload::text) <= 5000000
  )
);
alter table public.posting_snapshot enable row level security;
revoke all on public.posting_snapshot from public, anon, authenticated;
grant select on public.posting_snapshot to anon, authenticated;
create policy "read public posting snapshot" on public.posting_snapshot
  for select to anon, authenticated using (true);
