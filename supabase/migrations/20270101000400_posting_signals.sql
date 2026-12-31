set local lock_timeout = '5s';

create table public.posting_signals (
  job_id text primary key check (length(job_id) between 1 and 512),
  signals jsonb not null check (
    jsonb_typeof(signals) = 'object'
    and signals - array['pay', 'sponsorship'] = '{}'::jsonb
    and (not (signals ? 'pay') or (jsonb_typeof(signals->'pay') = 'string' and length(signals->>'pay') between 1 and 65))
    and (not (signals ? 'sponsorship') or coalesce(signals->>'sponsorship' in ('mentioned', 'welcome'), false))
  ),
  scanned_ms bigint not null check (scanned_ms > 0)
);
create index posting_signals_scan_idx on public.posting_signals (scanned_ms, job_id);

alter table public.posting_signals enable row level security;
revoke all on public.posting_signals from public, anon, authenticated;
grant select on public.posting_signals to anon, authenticated;
create policy "read recent public posting signals" on public.posting_signals
  for select to anon, authenticated using (
    scanned_ms > extract(epoch from statement_timestamp() - interval '48 hours') * 1000
    and scanned_ms <= extract(epoch from statement_timestamp()) * 1000
  );

create table public.posting_signal_state (
  id boolean primary key check (id),
  version bigint not null default 0,
  published_ms bigint not null default 0,
  full_published_ms bigint not null default 0
);
insert into public.posting_signal_state (id) values (true);
alter table public.posting_signal_state enable row level security;
revoke all on public.posting_signal_state from public, anon, authenticated;
grant select, update on public.posting_signal_state to service_role;

-- The head replaces the snapshot-only check. Each payload keeps its own cache key.
create function public.posting_index_head() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('snapshot', coalesce(p.generated_ms, 0), 'signals', s.version,
                            'published', s.published_ms, 'fullPublished', s.full_published_ms)
    from public.posting_signal_state s left join public.posting_snapshot p on p.id where s.id
$$;

-- A stale revision returns null, so the client never caches a racing publication
-- under the wrong version. One scalar response avoids PostgREST row limits.
create function public.read_posting_signals(revision bigint) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce((select jsonb_agg(row_to_json(r) order by r.job_id)
                     from public.posting_signals r
                    where r.scanned_ms > extract(epoch from statement_timestamp() - interval '48 hours') * 1000
                      and r.scanned_ms <= extract(epoch from statement_timestamp()) * 1000), '[]'::jsonb)
    from public.posting_signal_state s where s.id and s.version = revision
$$;

revoke all on function public.posting_index_head(), public.read_posting_signals(bigint) from public, anon, authenticated;
grant execute on function public.posting_index_head(), public.read_posting_signals(bigint) to anon, authenticated;
