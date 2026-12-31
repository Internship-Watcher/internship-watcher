-- We no longer read SmartRecruiters, so nothing would ever close these listings.
-- Apply after the config without its boards is on main and a run has finished, or the next run adds them back.
-- Delete instead of closing: a closed board copy would also hide the same job from the other lists.
-- Jobs someone tracks stay, and so do already closed ones.
set local lock_timeout = '3s';

delete from public.jobs j
 where j.source = 'smartrecruiters' and j.closed_at is null
   and not exists (select from public.user_jobs u where u.job_id = j.id);

select public.refresh_feed_snapshot();
