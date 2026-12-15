-- Site hardening: bound the public top_jobs RPC and cap what a user can store.
-- Constraints are NOT VALID so existing rows are left alone; new writes are checked.

-- top_jobs: same body as 20261130000000_feed_dedup.sql, with a capped offset and bounded filter text.
create or replace function public.top_jobs(
  p_days int,
  p_limit int,
  p_offset int,
  p_query text,
  p_term text,
  p_location text,
  p_source text
)
returns table (
  id text,
  company text,
  title text,
  location text,
  url text,
  terms text[],
  source text,
  category text,
  first_seen timestamptz,
  total_count bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  days int := greatest(0, least(coalesce(p_days, 45), 3650));
  page_size int := greatest(1, least(coalesce(p_limit, 24), 100));
  page_offset int := greatest(least(coalesce(p_offset, 0), 5000), 0);
  q text := left(p_query, 120);
  t text := left(p_term, 60);
  l text := left(p_location, 120);
  s text := left(p_source, 40);
begin
  if (select auth.uid()) is null then
    return query execute $query$
      select j.id, j.company, j.title, j.location, j.url, j.terms, j.source, j.category, j.first_seen, count(*) over ()
        from public.feed_jobs j
       where j.first_seen >= now() - make_interval(days => $1)
         and exists (select 1 from public.default_top_companies c where lower(c.name) = lower(j.company))
         and ($4 is null or j.company ilike '%' || $4 || '%' or j.title ilike '%' || $4 || '%' or j.location ilike '%' || $4 || '%')
         and ($5 is null or j.terms @> array[$5]::text[])
         and ($6 is null or j.location ilike '%' || $6 || '%')
         and ($7 is null or j.source = $7)
       order by j.first_seen desc, j.id asc
       limit $2 offset $3
    $query$ using days, page_size, page_offset, q, t, l, s;
  else
    return query execute $query$
      select j.id, j.company, j.title, j.location, j.url, j.terms, j.source, j.category, j.first_seen, count(*) over ()
        from public.feed_jobs j
       where j.first_seen >= now() - make_interval(days => $1)
         and exists (select 1 from public.user_top_companies c where c.user_id = (select auth.uid()) and lower(c.company) = lower(j.company))
         and ($4 is null or j.company ilike '%' || $4 || '%' or j.title ilike '%' || $4 || '%' or j.location ilike '%' || $4 || '%')
         and ($5 is null or j.terms @> array[$5]::text[])
         and ($6 is null or j.location ilike '%' || $6 || '%')
         and ($7 is null or j.source = $7)
       order by j.first_seen desc, j.id asc
       limit $2 offset $3
    $query$ using days, page_size, page_offset, q, t, l, s;
  end if;
end
$$;

alter table public.user_preferences
  add constraint user_preferences_size check (
    cardinality(roles) <= 50 and cardinality(locations) <= 50 and cardinality(terms) <= 20
    and cardinality(exclude_roles) <= 50 and cardinality(categories) <= 20
    and octet_length(array_to_string(roles, ',')) <= 4000
    and octet_length(array_to_string(locations, ',')) <= 4000
    and octet_length(array_to_string(terms, ',')) <= 1000
    and octet_length(array_to_string(exclude_roles, ',')) <= 4000
    and octet_length(array_to_string(categories, ',')) <= 1000
  ) not valid;

create function public.limit_top_company_overrides() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select from public.user_top_company_overrides where user_id = new.user_id and company = new.company)
     and (select count(*) from public.user_top_company_overrides where user_id = new.user_id) >= 500 then
    raise exception 'Too many top-company changes (limit 500)' using errcode = '54000';
  end if;
  return new;
end $$;

create trigger user_top_company_overrides_limit before insert on public.user_top_company_overrides
  for each row execute function public.limit_top_company_overrides();
