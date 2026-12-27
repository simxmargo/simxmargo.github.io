// The public_profile columns a visitor is allowed to read. Must match the anon grant
// in supabase/migrations/0022_private_profile_columns.sql: asking for any other column
// (or `*`) as anon fails with "permission denied".
//
// rate_card and mailing_address are deliberately absent. public_rate_card is the
// visitor-safe copy: the database drops the prices while the admin has them hidden.
export const PUBLIC_PROFILE_COLUMNS = [
  'display_name',
  'handle',
  'tagline',
  'bio_md',
  'avatar_url',
  'hero_image_url',
  'favicon_url',
  'location',
  'niche',
  'audience',
  'reply_to_email',
  'media_kit_url',
  'total_followers',
  'public_rate_card',
  'show_rates',
  'show_rates_section',
  'press_logos',
  'theme',
  'seo',
  'content',
  'is_published',
].join(',')
