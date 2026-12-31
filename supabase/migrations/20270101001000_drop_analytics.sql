-- The site no longer has status or analytics pages. This permanently deletes the stored page views.
-- Apply after the code without them is on main: the earlier nightly cleanup still reads page_views.
set local lock_timeout = '3s';

drop function if exists public.analytics_summary(timestamptz, timestamptz, text);
drop function if exists public.product_metrics();
drop function if exists public.track_page_view(text, text, text, text, text, text, text, text);
drop function if exists public.is_site_owner();
drop table if exists public.page_views;
drop table if exists public.site_owners;
