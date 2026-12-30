-- Apply between pipeline runs. All data returned by the RPCs comes from public views.
set local lock_timeout = '5s';

create table public.feed_change_state (
  id boolean primary key check (id),
  version bigint not null default 0,
  min_version bigint not null default 0,
  refreshed_at timestamptz,
  companies text[] not null default '{}',
  companies_version bigint not null default 0,
  posting_generation bigint,
  closure_status jsonb not null default '[]'
);

create table public.feed_change_rows (
  id text primary key,
  fingerprint bytea,
  last_seen timestamptz,
  version bigint not null,
  removed_at timestamptz
);
create index feed_change_rows_version_idx on public.feed_change_rows (version);
create index feed_change_rows_removed_idx on public.feed_change_rows (removed_at) where removed_at is not null;

alter table public.feed_change_state enable row level security;
alter table public.feed_change_rows enable row level security;
revoke all on public.feed_change_state, public.feed_change_rows from public, anon, authenticated, service_role;

insert into public.feed_change_state (id) values (true);

create function public.record_feed_changes() returns void
language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  recorded_at timestamptz := date_trunc('milliseconds', clock_timestamp());
  cutoff timestamptz := recorded_at - interval '1080 hours';
  previous public.feed_change_state%rowtype;
  next_version bigint;
  names text[];
  changed boolean;
  pruned_version bigint;
  observed_generation bigint;
  closures jsonb;
begin
  select * into strict previous from public.feed_change_state where id for update;
  next_version := previous.version + 1;
  select coalesce(array_agg(name order by name), '{}') into names from public.default_top_companies;

  -- Read the large posting document only after a new publication. Subsequent
  -- pipeline runs use the compact closure list to detect exact reopen crossings.
  select p.generated_ms,
         case when p.generated_ms = previous.posting_generation then previous.closure_status
              else jsonb_build_array(
                jsonb_build_object('updated', p.payload#>'{simplify,updated}', 'closed', p.payload#>'{simplify,closed}'),
                jsonb_build_object('updated', p.payload#>'{vanshb03,updated}', 'closed', p.payload#>'{vanshb03,closed}')
              ) end
    into observed_generation, closures from public.posting_snapshot p where p.id;
  closures := coalesce(closures, '[]'::jsonb);

  with statuses as materialized (
    select status, (status->>'updated')::numeric as observed_ms
      from jsonb_array_elements(closures) as s(status)
     where jsonb_typeof(status->'updated') = 'number'
  ), observations as materialized (
    select closed.id, max(observed_ms) as observed_ms
      from statuses
     cross join lateral jsonb_array_elements_text(case when jsonb_typeof(status->'closed') = 'array'
                                                       then status->'closed' else '[]'::jsonb end) closed(id)
     where observed_ms > extract(epoch from recorded_at - interval '48 hours') * 1000
       and observed_ms <= extract(epoch from recorded_at) * 1000
     group by closed.id
  ), live as materialized (
    select f.id, f.last_seen, o.observed_ms,
           decode(md5(row(f.identity, f.company, f.title, f.location, f.url, f.source,
                          f.terms, f.category, f.first_seen, f.member_identities, f.member_role_labels)::text), 'hex') as fingerprint
      from public.feed_jobs f left join observations o on o.id = f.id
     where f.last_seen >= cutoff
  ), upserts as (
    insert into public.feed_change_rows as r (id, fingerprint, last_seen, version)
      select l.id, l.fingerprint, l.last_seen, next_version
        from live l left join public.feed_change_rows old on old.id = l.id
       where old.fingerprint is distinct from l.fingerprint
          or old.last_seen > l.last_seen
          -- Renew the lower bound several days before expiry. Stagger by ID
          -- so jobs first published together do not all need a renewal together.
          or (old.last_seen < cutoff + interval '3 days'
                + (abs(hashtext(l.id)::bigint) % 96) * interval '1 hour'
              and old.last_seen < l.last_seen)
          -- Mirror the site's millisecond comparison for posting-status closures.
          or (date_trunc('milliseconds', old.last_seen) <= to_timestamp(l.observed_ms::double precision / 1000)
              and date_trunc('milliseconds', l.last_seen) > to_timestamp(l.observed_ms::double precision / 1000))
    on conflict (id) do update set fingerprint = excluded.fingerprint, last_seen = excluded.last_seen,
      version = excluded.version, removed_at = null
    returning 1
  ), removals as (
    update public.feed_change_rows r
       set fingerprint = null, last_seen = null, version = next_version, removed_at = recorded_at
     where r.removed_at is null and not exists (select from live l where l.id = r.id)
    returning 1
  )
  select exists (select from upserts) or exists (select from removals) into changed;

  with pruned as (
    delete from public.feed_change_rows
     where removed_at < recorded_at - interval '7 days'
    returning version
  )
  select max(version) into pruned_version from pruned;

  update public.feed_change_state
     set version = case when changed or names <> previous.companies then next_version else previous.version end,
         refreshed_at = recorded_at,
         min_version = greatest(previous.min_version, pruned_version),
         companies = names,
         companies_version = case when names <> previous.companies then next_version else previous.companies_version end,
         posting_generation = observed_generation,
         closure_status = closures
   where id;
end;
$$;
revoke all on function public.record_feed_changes() from public, anon, authenticated, service_role;

create or replace function public.refresh_feed_snapshot() returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- Serialize refresh and publication together. The row lock lasts through commit.
  perform 1 from public.feed_change_state where id for update;
  refresh materialized view concurrently public.feed_jobs_snapshot;
  begin
    perform public.record_feed_changes();
  exception when query_canceled or others then
    -- Keep the existing pipeline refresh operational. The API rejects this publication,
    -- and the next successful refresh compares against the last committed version.
    update public.feed_change_state set refreshed_at = null where id;
    raise warning 'Feed changes could not be recorded (SQLSTATE %)', sqlstate;
  end;
end;
$$;

-- Refresh once so the first published timestamp has a known age.
refresh materialized view concurrently public.feed_jobs_snapshot;
select public.record_feed_changes();

create function public.feed_change_head() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('version', version, 'updatedAt', floor(extract(epoch from refreshed_at) * 1000))
    from public.feed_change_state where id
$$;

-- One MVCC snapshot covers the version, the job rows, removals and companies.
-- A scalar JSON response also avoids truncation by PostgREST's row limit.
create function public.read_feed_changes(since_version bigint default null) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with head as (
    select s.*, coalesce(since_version < min_version or since_version > version, false) as reset
      from public.feed_change_state s where id
  ), changes as materialized (
    select r.* from public.feed_change_rows r cross join head h
     where h.refreshed_at is not null and not h.reset
       and r.version > coalesce(since_version, -1)
  )
  select jsonb_build_object(
    'version', h.version, 'updatedAt', floor(extract(epoch from h.refreshed_at) * 1000), 'reset', h.reset,
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'identity', f.identity, 'company', f.company, 'title', f.title,
        'location', f.location, 'url', f.url, 'source', f.source, 'terms', f.terms,
        'category', f.category, 'first_seen', f.first_seen, 'last_seen', r.last_seen,
        'member_identities', f.member_identities, 'member_role_labels', f.member_role_labels))
        from changes r join public.feed_jobs f on f.id = r.id where r.removed_at is null
    ), '[]'::jsonb),
    'removed', coalesce((select jsonb_agg(r.id) from changes r
                          where since_version is not null and r.removed_at is not null), '[]'::jsonb)
  ) || case when since_version is null or h.companies_version > since_version
           then jsonb_build_object('companies', h.companies) else '{}'::jsonb end
    from head h
$$;

revoke all on function public.feed_change_head(), public.read_feed_changes(bigint) from public, anon, authenticated;
grant execute on function public.feed_change_head(), public.read_feed_changes(bigint) to anon, authenticated;
