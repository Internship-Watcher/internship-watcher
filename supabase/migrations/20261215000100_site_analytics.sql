create table public.page_views (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  path text not null, referrer_host text, country text, device text, browser text, os text,
  visitor text not null, session text not null
);
create index page_views_at_idx on public.page_views (at);
create index page_views_visitor_at_idx on public.page_views (visitor, at desc);
alter table public.page_views enable row level security;
revoke all on public.page_views from public, anon, authenticated;

create table public.site_owners (user_id uuid primary key references auth.users (id) on delete cascade);
alter table public.site_owners enable row level security;
revoke all on public.site_owners from public, anon, authenticated;

create function public.track_page_view(p_path text, p_referrer_host text, p_country text, p_device text, p_browser text, p_os text, p_visitor text, p_session text)
returns void language plpgsql security definer set search_path = '' as $$
declare previous_session text;
        clean_path text := pg_catalog.split_part(pg_catalog.btrim(p_path), '?', 1);
begin
  if clean_path is null or pg_catalog.length(clean_path) > 300 or pg_catalog.left(clean_path, 1) <> '/'
     or p_visitor is null or p_visitor !~ '^[0-9a-fA-F]{1,64}$'
     or p_session is null or p_session !~ '^[0-9a-fA-F]{1,64}$' then return; end if;
  -- Serialize a visitor's inserts to enforce the cap even for concurrent requests.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_visitor, 0));
  if (select count(*) from public.page_views where visitor = p_visitor and at > pg_catalog.now() - interval '1 minute') >= 60 then return; end if;
  -- The server supplies a fresh seed; reuse it until 30 minutes of inactivity.
  -- The daily visitor rotation bounds session continuity to one UTC day.
  select session into previous_session from public.page_views
    where visitor = p_visitor and at > pg_catalog.now() - interval '30 minutes'
    order by at desc, id desc limit 1;
  insert into public.page_views (path, referrer_host, country, device, browser, os, visitor, session)
  values (clean_path, pg_catalog.left(pg_catalog.btrim(p_referrer_host), 64), pg_catalog.left(pg_catalog.btrim(p_country), 64), pg_catalog.left(pg_catalog.btrim(p_device), 64), pg_catalog.left(pg_catalog.btrim(p_browser), 64), pg_catalog.left(pg_catalog.btrim(p_os), 64), p_visitor, coalesce(previous_session, p_session));
end $$;
revoke all on function public.track_page_view(text,text,text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.track_page_view(text,text,text,text,text,text,text,text) to service_role;

create function public.analytics_summary(p_from timestamptz, p_to timestamptz, p_bucket text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if not exists (select 1 from public.site_owners where user_id = auth.uid()) then raise exception 'forbidden'; end if;
  if p_from is null or p_to is null or p_from >= p_to or p_bucket not in ('hour','day') or p_bucket is null then raise exception 'invalid window'; end if;
  with all_views as (
    select *, case when at >= p_from then 'current' else 'previous' end as period
    from public.page_views where at >= p_from - (p_to - p_from) and at < p_to
  ), sessions as (
    select period, session, count(*) as n, extract(epoch from max(at)-min(at)) as duration
    from all_views group by period, session
  ), metrics as (
    select periods.period,
      (select count(distinct visitor) from all_views v where v.period = periods.period) as visitors,
      (select count(*) from sessions s where s.period = periods.period) as visits,
      (select count(*) from all_views v where v.period = periods.period) as views,
      coalesce((select 1.0 * count(*) filter (where n = 1) / nullif(count(*), 0) from sessions s where s.period = periods.period), 0) as bounce_rate,
      coalesce((select avg(duration) from sessions s where s.period = periods.period), 0) as avg_duration_s
    from (values ('current'), ('previous')) periods(period)
  ), current_views as (select * from all_views where period = 'current'),
  ranked as (
    select *, row_number() over (partition by session order by at, id) as first_rank,
      row_number() over (partition by session order by at desc, id desc) as last_rank from current_views
  ), dimensions as (
    select d.kind, d.key, count(distinct r.visitor) as visitors
    from ranked r cross join lateral (values
      ('pages', r.path), ('entry_pages', case when r.first_rank = 1 then r.path end),
      ('exit_pages', case when r.last_rank = 1 then r.path end), ('referrers', r.referrer_host),
      ('countries', r.country), ('devices', r.device), ('browsers', r.browser), ('os', r.os)
    ) d(kind, key) where d.key is not null and d.key <> '' group by d.kind, d.key
  ), dimension_lists as (
    select kind, jsonb_agg(jsonb_build_object('key', key, 'visitors', visitors) order by visitors desc, key) as items
    from (select *, row_number() over (partition by kind order by visitors desc, key) as rank from dimensions) d
    where rank <= 10 group by kind
  )
  select (select to_jsonb(m) - 'period' from metrics m where period = 'current') || jsonb_build_object(
    'prev', (select to_jsonb(m) - 'period' from metrics m where period = 'previous'),
    'series', coalesce((select jsonb_agg(jsonb_build_object('t', t, 'views', views, 'visitors', visitors) order by t) from
      (select date_trunc(p_bucket, at, 'UTC') as t, count(*) as views, count(distinct visitor) as visitors from current_views group by 1) x), '[]'::jsonb),
    'pages', coalesce((select items from dimension_lists where kind = 'pages'), '[]'::jsonb),
    'entry_pages', coalesce((select items from dimension_lists where kind = 'entry_pages'), '[]'::jsonb),
    'exit_pages', coalesce((select items from dimension_lists where kind = 'exit_pages'), '[]'::jsonb),
    'referrers', coalesce((select items from dimension_lists where kind = 'referrers'), '[]'::jsonb),
    'countries', coalesce((select items from dimension_lists where kind = 'countries'), '[]'::jsonb),
    'devices', coalesce((select items from dimension_lists where kind = 'devices'), '[]'::jsonb),
    'browsers', coalesce((select items from dimension_lists where kind = 'browsers'), '[]'::jsonb),
    'os', coalesce((select items from dimension_lists where kind = 'os'), '[]'::jsonb),
    'heatmap', coalesce((select jsonb_agg(jsonb_build_object('dow', dow, 'hour', hour, 'visitors', visitors) order by dow, hour) from
      (select extract(dow from at at time zone 'UTC') as dow, extract(hour from at at time zone 'UTC') as hour, count(distinct visitor) as visitors from current_views group by 1, 2) h), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.analytics_summary(timestamptz,timestamptz,text) from public, anon, authenticated;
grant execute on function public.analytics_summary(timestamptz,timestamptz,text) to authenticated;

create function public.product_metrics() returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.site_owners where user_id = auth.uid()) then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'open_jobs_by_source', coalesce((select jsonb_agg(jsonb_build_object('key', source, 'n', n) order by n desc, source) from (select source, count(*) as n from public.feed_jobs where first_seen >= now() - interval '45 days' group by source) j), '[]'::jsonb),
    'new_jobs_per_day', coalesce((select jsonb_agg(jsonb_build_object('t', day, 'n', n) order by day) from (select (first_seen at time zone 'UTC')::date as day, count(*) as n from public.jobs where first_seen >= now() - interval '30 days' group by 1) j), '[]'::jsonb),
    'signups', (select jsonb_build_object('total', count(*), 'last_7d', count(*) filter (where created_at >= now() - interval '7 days')) from public.profiles),
    'tracker', (select jsonb_build_object('saved', count(*) filter (where status = 'saved'), 'applied', count(*) filter (where status = 'applied')) from public.user_jobs),
    'active_watches', null
  );
end $$;
revoke all on function public.product_metrics() from public, anon, authenticated;
grant execute on function public.product_metrics() to authenticated;
