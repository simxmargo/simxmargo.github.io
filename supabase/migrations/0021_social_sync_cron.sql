-- Automatic follower-count sync for the media kit's Reach section.
--
-- Settings (admin-editable in Studio → Social stats):
--   social_sync_enabled      on/off switch (default on)
--   social_sync_every_hours  6 | 12 | 24 | 48 | 168 (default 24 = daily)
--   social_sync_last_run     when the last full sync ran (written by the function)
--
-- pg_cron ticks `sync-socials` HOURLY. A tick is free: the function reads the two
-- settings and exits unless sync is on AND the interval has elapsed — only a real
-- run calls ScrapeCreators. It pulls TikTok / Instagram / Facebook follower counts from ScrapeCreators
-- (3 credits a run) and writes them to social_stats, so the public TOTAL REACH —
-- SUM(social_stats.followers) while public_profile.total_followers is null —
-- keeps itself current. See supabase/functions/sync-socials/index.ts.
--
-- Same wiring as 0018 (topup-leads): the CRON_SECRET and project base URL are read
-- out of the existing drain-send-queue job's command server-side, so the secret
-- never appears in this PUBLIC repo. Idempotent — `npm run db:apply` re-runs every
-- migration file; the job is replaced in place.

begin;

alter table public.app_settings
  add column if not exists social_sync_enabled boolean not null default true,
  add column if not exists social_sync_every_hours int not null default 24,
  add column if not exists social_sync_last_run timestamptz;

alter table public.app_settings drop constraint if exists app_settings_social_sync_every_hours_check;
alter table public.app_settings add constraint app_settings_social_sync_every_hours_check
  check (social_sync_every_hours in (6, 12, 24, 48, 168));

comment on column public.app_settings.social_sync_enabled is
  'Auto-sync follower counts (TikTok/Instagram/Facebook) from ScrapeCreators. Off = cron ticks do nothing; manual Sync now still works.';
comment on column public.app_settings.social_sync_every_hours is
  'Hours between automatic follower syncs. Each run costs 3 ScrapeCreators credits.';
comment on column public.app_settings.social_sync_last_run is
  'When sync-socials last ran a full sync (cron or Sync now). The interval counts from here.';

do $$
declare
  secret text;
  base   text;
  jid    bigint;
begin
  if not exists (select 1 from pg_namespace where nspname = 'cron') then
    return;
  end if;

  select (regexp_match(command, $re$'x-cron-secret'\s*,\s*'([^']+)'$re$))[1],
         (regexp_match(command, $re$url\s*:=\s*'(https://[^/]+)/functions$re$))[1]
    into secret, base
    from cron.job
   where jobname = 'drain-send-queue';

  if secret is null or base is null then
    raise notice 'sync-socials not scheduled: could not read the cron secret from drain-send-queue.';
    return;
  end if;

  select jobid into jid from cron.job where jobname = 'sync-socials';
  if jid is not null then
    perform cron.unschedule(jid);
  end if;

  perform cron.schedule(
    'sync-socials',
    '0 * * * *',
    format(
      $cmd$
      select net.http_post(
        url     := %L,
        headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',%L),
        body    := '{}'::jsonb,
        timeout_milliseconds := 60000
      );
      $cmd$,
      base || '/functions/v1/sync-socials',
      secret
    )
  );
end $$;

commit;
