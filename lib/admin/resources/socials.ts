import { supabaseBrowser } from '@/lib/supabase/browser'
import { fnErrorMessage } from '@/lib/admin/fnError'
import type { Platform, SocialStat } from '@/lib/mediakit-types'

// Browser-only data layer for the "simxmargo" social_stats table. This replicates
// the old app/api/admin/socials route handlers EXACTLY, but talks to Supabase
// directly through the authenticated admin session (supabaseBrowser). RLS
// (`is_admin()`) is the security boundary; there is no service-role key here.

// The camelCase shape SocialStatsEditor reads (a DIRECT array, NOT wrapped in
// { data }). Extends SocialStat with the UI `visible` mirror + integration
// provenance (source / syncedAt). Mirrors the route's mapSocial output exactly.
export interface SocialRow extends SocialStat {
  isVisible: boolean
  visible: boolean
  source: string // 'manual' | 'api' — integration provenance
  syncedAt: string | null
}

// Map a snake_case social_stats row → the camelCase shape the editor reads. The
// editor expects a UI `visible` flag derived from is_visible. Mirrors the route.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapSocial(r: any): SocialRow {
  return {
    platform: r.platform as Platform,
    handle: r.handle ?? '',
    profileUrl: r.profile_url ?? '',
    followers: Number(r.followers ?? 0),
    avgViews: r.avg_views != null ? Number(r.avg_views) : null,
    engagementRate: r.engagement_rate != null ? Number(r.engagement_rate) : null,
    growth30d: r.growth_30d != null ? Number(r.growth_30d) : null,
    history: Array.isArray(r.history) ? r.history : [],
    isVisible: r.is_visible ?? true,
    visible: r.is_visible ?? true,
    source: r.source ?? 'manual',
    syncedAt: r.synced_at ?? null,
  }
}

// Replicates GET /api/admin/socials: list every row (incl. hidden), ordered by
// sort_order asc, mapped snake_case → camelCase. Throws on error.
export async function readSocials(): Promise<SocialRow[]> {
  const sb = supabaseBrowser
  if (!sb) throw new Error('Studio is not configured.')

  const { data, error } = await sb
    .from('social_stats')
    .select('*')
    .order('sort_order', { ascending: true })

  if (error) throw new Error(error.message)
  return (data ?? []).map(mapSocial)
}

// Whitelisted camelCase patch accepted by saveSocial (mirrors the route's PUT map).
// Only keys present on the patch are written, so saving is always a partial update.
export interface SocialSavePatch {
  handle?: string | null
  profileUrl?: string | null
  followers?: number | null
  avgViews?: number | null
  engagementRate?: number | null
  growth30d?: number | null
  isVisible?: boolean
}

// Replicates PUT /api/admin/socials: whitelist camelCase → snake_case columns,
// then update the matching platform row (the natural key). Numeric coercion
// mirrors the route (followers/avgViews truncated to ints; rates kept as floats;
// null stays null). Throws on error (RLS `is_admin()` gates the write).
export async function saveSocial(idOrPlatform: string, patch: SocialSavePatch): Promise<void> {
  const sb = supabaseBrowser
  if (!sb) throw new Error('Studio is not configured.')

  const b = patch as Record<string, unknown>
  const updates: Record<string, unknown> = {}

  // Store handles CANONICALLY — bare, no leading "@" — so the data is consistent
  // across platforms (TikTok vs Instagram used to differ). The public UI re-adds the
  // "@" at render time (PortfolioGrid), and the URL/scrape helpers strip it anyway.
  if ('handle' in b) {
    updates.handle = typeof b.handle === 'string' ? b.handle.replace(/^@+/, '').trim() : b.handle
  }
  if ('profileUrl' in b) updates.profile_url = b.profileUrl
  if ('followers' in b) {
    updates.followers = b.followers === null ? null : Math.trunc(Number(b.followers))
  }
  if ('avgViews' in b) {
    updates.avg_views = b.avgViews === null ? null : Math.trunc(Number(b.avgViews))
  }
  if ('engagementRate' in b) {
    updates.engagement_rate = b.engagementRate === null ? null : Number(b.engagementRate)
  }
  if ('growth30d' in b) {
    updates.growth_30d = b.growth30d === null ? null : Number(b.growth30d)
  }
  if ('isVisible' in b) updates.is_visible = b.isVisible

  if (Object.keys(updates).length === 0) {
    throw new Error('No editable fields supplied.')
  }
  updates.updated_at = new Date().toISOString()

  const { error } = await sb.from('social_stats').update(updates).eq('platform', idOrPlatform)
  if (error) throw new Error(error.message)
}

// Client half of the `sync-socials` Edge Function: pulls live follower counts for
// TikTok / Instagram / Facebook from ScrapeCreators and writes them server-side
// (the same function runs daily from pg_cron). Omit `platform` to sync all three.
export interface SyncResult {
  platform: string
  ok: boolean
  followers?: number
  previous?: number
  error?: string
}

export async function syncSocials(platform?: string): Promise<SyncResult[]> {
  const sb = supabaseBrowser
  if (!sb) throw new Error('Studio is not configured.')
  try {
    const { data, error } = await sb.functions.invoke('sync-socials', { body: platform ? { platform } : {} })
    if (error) throw error
    return Array.isArray(data?.results) ? (data.results as SyncResult[]) : []
  } catch (e) {
    throw new Error(await fnErrorMessage(e, 'Could not sync follower counts.'))
  }
}

// Auto-sync settings (app_settings id=1, migration 0021). The hourly cron tick reads
// these and only spends credits when sync is on and the interval has elapsed.
export const SYNC_INTERVALS = [6, 12, 24, 48, 168] as const
export type SyncInterval = (typeof SYNC_INTERVALS)[number]

export interface SyncSettings {
  enabled: boolean
  everyHours: SyncInterval
  lastRun: string | null
}

export async function readSyncSettings(): Promise<SyncSettings> {
  const sb = supabaseBrowser
  if (!sb) throw new Error('Studio is not configured.')
  const { data, error } = await sb
    .from('app_settings')
    .select('social_sync_enabled,social_sync_every_hours,social_sync_last_run')
    .eq('id', 1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const every = Number(data?.social_sync_every_hours ?? 24)
  return {
    enabled: data?.social_sync_enabled !== false,
    everyHours: (SYNC_INTERVALS as readonly number[]).includes(every) ? (every as SyncInterval) : 24,
    lastRun: data?.social_sync_last_run ?? null,
  }
}

export async function saveSyncSettings(patch: { enabled?: boolean; everyHours?: SyncInterval }): Promise<void> {
  const sb = supabaseBrowser
  if (!sb) throw new Error('Studio is not configured.')
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (patch.enabled !== undefined) row.social_sync_enabled = patch.enabled
  if (patch.everyHours !== undefined) row.social_sync_every_hours = patch.everyHours
  const { error } = await sb.from('app_settings').update(row).eq('id', 1)
  if (error) throw new Error(error.message)
}
