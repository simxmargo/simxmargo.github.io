-- Stop the public (anon) key from reading hidden rates and the mailing address.
--
-- WHY: "Show prices" (0009) and "Show rates section" (0011) only changed what the
-- page RENDERED. The public page read `select *`, so the full rate card still went
-- to every visitor, in the API response and baked into the exported HTML. RLS picks
-- rows, not columns, so it could not help.
--
-- HOW
--   1. public_rate_card: the visitor-safe copy of rate_card, kept in step by a
--      trigger. Prices are dropped while either toggle is off; notes are dropped
--      too while the whole section is hidden. Deliverable names always stay,
--      because the contact form's Package list is built from them.
--      (A trigger, not a generated column: scripts/backup.mjs restores by POSTing
--      whole rows, and Postgres rejects writes to a generated column.)
--   2. anon loses table-wide access and gets SELECT on the public columns only.
--      The signed-in admin is untouched and still reads and writes rate_card.
--   3. The published-row policy covers anon only, so a signed-in non-admin sees no row.
--
-- ADDING A COLUMN to public_profile that the public page needs? Grant it here and
-- list it in lib/mediakit/publicProfileColumns.ts. Until then it stays private.
--
-- Idempotent: `npm run db:apply` re-runs every migration file.

begin;

alter table public.public_profile
  add column if not exists public_rate_card jsonb not null default '[]'::jsonb;

comment on column public.public_profile.public_rate_card is
  'Visitor-safe copy of rate_card, written by trigger. Never edit by hand; edit rate_card.';

create or replace function public.set_public_rate_card() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.public_rate_card := coalesce(
    (
      select jsonb_agg(
               jsonb_build_object(
                 'deliverable', coalesce(r.item->>'deliverable', ''),
                 'price', case when new.show_rates and new.show_rates_section
                               then coalesce(r.item->>'price', '') else '' end,
                 'note',  case when new.show_rates_section
                               then coalesce(r.item->>'note', '') else '' end
               )
               order by r.pos
             )
        from jsonb_array_elements(
               case when jsonb_typeof(new.rate_card) = 'array' then new.rate_card else '[]'::jsonb end
             ) with ordinality as r(item, pos)
    ),
    '[]'::jsonb
  );
  return new;
end $$;

revoke execute on function public.set_public_rate_card() from public, anon, authenticated;

drop trigger if exists trg_public_rate_card on public.public_profile;
create trigger trg_public_rate_card
  before insert or update on public.public_profile
  for each row execute function public.set_public_rate_card();

-- Fill the existing row (the trigger does the work).
update public.public_profile set rate_card = rate_card where id = 1;

revoke all on public.public_profile from anon;
grant select (
  id, display_name, handle, tagline, bio_md, avatar_url, hero_image_url, cover_image_url,
  favicon_url, location, niche, audience, reply_to_email, media_kit_url, total_followers,
  public_rate_card, show_rates, show_rates_section, press_logos, theme, seo, content,
  is_published, updated_at
) on public.public_profile to anon;

-- Column grants can't separate the admin from any other signed-in account: both are
-- `authenticated`. So signed-in users reach this table through "admin all" (is_admin())
-- only, and the published-row policy (0003) is for visitors alone.
drop policy if exists "public read published" on public.public_profile;
create policy "public read published" on public.public_profile
  for select to anon using (is_published = true);

commit;
