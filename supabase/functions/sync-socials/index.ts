// `sync-socials` Edge Function — keeps the media kit's follower counts (and so the
// public TOTAL REACH, which is SUM(social_stats.followers) while
// public_profile.total_followers is null) current without anyone typing them.
//
// WHERE THE COUNTS COME FROM
//   ScrapeCreators profile endpoints, one credit per platform per run:
//     TikTok    GET /v1/tiktok/profile?handle=…     → statsV2.followerCount (exact, string)
//                                                     stats.followerCount   (rounded fallback)
//     Instagram GET /v1/instagram/profile?handle=…  → data.user.edge_followed_by.count
//     Facebook  GET /v1/facebook/profile?url=…      → followerCount
//   Verified 2026-12-13 against simxmargo / officialsimxmargo. Facebook needs the PAGE
//   url — the bare "simxmargo" handle resolves to a different, private profile — so it
//   prefers social_stats.profile_url over the handle.
//
// WHAT A RUN WRITES (per platform, only on a good read)
//   followers, source='api', synced_at, updated_at, plus the current PH month's
//   bucket in `history` ([{date:'YYYY-MM', followers}], capped at 24) and growth_30d
//   against the previous month's bucket when there is one.
//
// GUARD: a count that is missing, zero, or under half of the stored value is NOT
//   written — a scrape returning a wrong/rounded/empty profile must never wipe the
//   reach on the public page. The run reports it instead; a real drop that big can
//   still be typed in by hand.
//
// TWO CALLERS: the HOURLY pg_cron tick (x-cron-secret; migration 0021) and the
//   studio's Social stats "Sync now" / per-platform Fetch buttons (admin JWT).
//   Body: {} for every supported platform, or { platform: 'tiktok' } for one.
//
// SCHEDULE GATE (cron only): a tick reads app_settings.social_sync_enabled /
//   social_sync_every_hours / social_sync_last_run and returns { skipped } without
//   touching ScrapeCreators unless sync is on and the interval has elapsed. So the
//   admin's toggle + frequency take effect with no cron change, and skipped ticks
//   cost no credits. Admin calls always run.
//
// Deploy (no JWT verification at the gateway — the cron caller has no JWT; the
// function authorizes cron-secret OR admin itself):
//   ./node_modules/.bin/supabase functions deploy sync-socials \
//     --project-ref zzgypushqcpchfxrjexc --use-api --no-verify-jwt

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { json, preflight } from '../_shared/http.ts'
import { requireAdmin } from '../_shared/auth.ts'
import { isCronCaller } from '../_shared/cronAuth.ts'

const SC_BASE = 'https://api.scrapecreators.com'
const SC_TIMEOUT = 30_000
const SUPPORTED = ['tiktok', 'instagram', 'facebook'] as const
type Supported = (typeof SUPPORTED)[number]
const HISTORY_CAP = 24
const MAX_DROP = 0.5 // reject a read below 50% of the stored count
const PH_OFFSET_MS = 8 * 60 * 60 * 1000
// Ticks are hourly and land a few seconds apart, so allow slack or a 24h interval
// would slip to 25h every day.
const TICK_SLACK_MS = 10 * 60 * 1000

interface Row {
  platform: string
  handle: string | null
  profile_url: string | null
  followers: number | string | null
  history: unknown
}

interface Result {
  platform: string
  ok: boolean
  followers?: number
  previous?: number
  error?: string
}

function bare(handle: string | null): string {
  return (handle ?? '').replace(/^@+/, '').trim()
}

// First path segment of a stored profile URL ("/@simxmargo" → "simxmargo").
function handleFromUrl(profileUrl: string | null): string {
  try {
    const seg = new URL(profileUrl ?? '').pathname.split('/').filter(Boolean)[0] ?? ''
    return decodeURIComponent(seg).replace(/^@+/, '')
  } catch {
    return ''
  }
}

function isFacebookUrl(profileUrl: string | null): boolean {
  try {
    const u = new URL(profileUrl ?? '')
    const h = u.hostname.toLowerCase().replace(/^www\.|^m\./, '')
    return u.protocol === 'https:' && (h === 'facebook.com' || h === 'fb.com')
  } catch {
    return false
  }
}

function endpointFor(row: Row): string | null {
  const platform = row.platform as Supported
  if (platform === 'facebook') {
    const url = isFacebookUrl(row.profile_url)
      ? row.profile_url!
      : bare(row.handle)
        ? `https://www.facebook.com/${encodeURIComponent(bare(row.handle))}`
        : ''
    return url ? `${SC_BASE}/v1/facebook/profile?url=${encodeURIComponent(url)}` : null
  }
  const handle = bare(row.handle) || handleFromUrl(row.profile_url)
  if (!handle) return null
  return `${SC_BASE}/v1/${platform}/profile?handle=${encodeURIComponent(handle)}`
}

function toCount(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null
}

// deno-lint-ignore no-explicit-any
function readFollowers(platform: Supported, j: any): number | null {
  if (platform === 'tiktok') {
    return toCount(j?.statsV2?.followerCount) ?? toCount(j?.stats?.followerCount) ?? toCount(j?.user?.stats?.followerCount)
  }
  if (platform === 'instagram') {
    return toCount(j?.data?.user?.edge_followed_by?.count) ?? toCount(j?.user?.edge_followed_by?.count)
  }
  return toCount(j?.followerCount) ?? toCount(j?.follower_count)
}

async function fetchFollowers(row: Row, key: string): Promise<{ count?: number; error?: string }> {
  const url = endpointFor(row)
  if (!url) return { error: 'No handle or profile URL saved.' }
  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'x-api-key': key, accept: 'application/json' },
      signal: AbortSignal.timeout(SC_TIMEOUT),
    })
  } catch (e) {
    return { error: e instanceof Error && e.name === 'TimeoutError' ? 'ScrapeCreators timed out.' : 'Could not reach ScrapeCreators.' }
  }
  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403
        ? ' API key rejected.'
        : res.status === 402
          ? ' Out of ScrapeCreators credits.'
          : res.status === 404
            ? ' Profile not found.'
            : res.status === 429
              ? ' Rate limited.'
              : ''
    return { error: `ScrapeCreators error (HTTP ${res.status}).${hint}` }
  }
  let j: unknown = null
  try {
    j = await res.json()
  } catch {
    return { error: 'ScrapeCreators returned an unreadable response.' }
  }
  // deno-lint-ignore no-explicit-any
  if ((j as any)?.isPrivate === true) return { error: 'Profile is private or the URL points at the wrong page.' }
  const count = readFollowers(row.platform as Supported, j)
  return count ? { count } : { error: 'No follower count in the response.' }
}

function phMonth(offsetMonths = 0): string {
  const ph = new Date(Date.now() + PH_OFFSET_MS)
  const d = new Date(Date.UTC(ph.getUTCFullYear(), ph.getUTCMonth() + offsetMonths, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

type Point = { date: string; followers: number }

function nextHistory(history: unknown, followers: number): { history: Point[]; growth30d: number | null } {
  const points: Point[] = (Array.isArray(history) ? history : []).filter(
    (p): p is Point => typeof p?.date === 'string' && typeof p?.followers === 'number',
  )
  const month = phMonth()
  const merged = [...points.filter((p) => p.date !== month), { date: month, followers }]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_CAP)
  const prev = merged.find((p) => p.date === phMonth(-1))
  const growth30d = prev && prev.followers > 0 ? Math.round(((followers - prev.followers) / prev.followers) * 10000) / 100 : null
  return { history: merged, growth30d }
}

Deno.serve(async (req) => {
  const pre = preflight(req)
  if (pre) return pre
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)

  const fromCron = isCronCaller(req)
  if (!fromCron) {
    const denied = await requireAdmin(req)
    if (denied) return denied
  }

  const key = Deno.env.get('SCRAPECREATORS_API_KEY')?.trim()
  if (!key) return json({ error: 'SCRAPECREATORS_API_KEY is not set as an Edge Function secret.' }, 503)

  const url = Deno.env.get('SUPABASE_URL')
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !serviceKey) return json({ error: 'Missing Supabase env.' }, 500)
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

  if (fromCron) {
    const { data: st, error: stErr } = await db
      .from('app_settings')
      .select('social_sync_enabled,social_sync_every_hours,social_sync_last_run')
      .eq('id', 1)
      .maybeSingle()
    if (stErr) return json({ error: stErr.message }, 500)
    if (st?.social_sync_enabled === false) return json({ skipped: 'auto-sync is off' })
    const everyMs = Number(st?.social_sync_every_hours ?? 24) * 3_600_000
    const last = st?.social_sync_last_run ? Date.parse(st.social_sync_last_run) : 0
    if (last && Date.now() - last < everyMs - TICK_SLACK_MS) return json({ skipped: 'not due yet' })
  }

  let body: { platform?: unknown } = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const only = typeof body.platform === 'string' ? body.platform : null
  if (only && !SUPPORTED.includes(only as Supported)) {
    return json({ error: `Auto-sync supports ${SUPPORTED.join(', ')} only.` }, 400)
  }

  const { data, error } = await db
    .from('social_stats')
    .select('platform,handle,profile_url,followers,history')
    .in('platform', only ? [only] : [...SUPPORTED])
  if (error) return json({ error: error.message }, 500)

  const rows = (data ?? []) as Row[]
  const results: Result[] = await Promise.all(
    rows.map(async (row): Promise<Result> => {
      const previous = Number(row.followers ?? 0)
      const got = await fetchFollowers(row, key)
      if (!got.count) return { platform: row.platform, ok: false, previous, error: got.error }
      if (previous > 0 && got.count < previous * MAX_DROP) {
        return {
          platform: row.platform,
          ok: false,
          previous,
          followers: got.count,
          error: `Read ${got.count.toLocaleString('en-US')}, under half the saved ${previous.toLocaleString('en-US')} — not saved. Enter it by hand if it's real.`,
        }
      }
      const { history, growth30d } = nextHistory(row.history, got.count)
      const now = new Date().toISOString()
      const patch: Record<string, unknown> = {
        followers: got.count,
        source: 'api',
        synced_at: now,
        updated_at: now,
        history,
      }
      if (growth30d !== null) patch.growth_30d = growth30d
      const { error: upErr } = await db.from('social_stats').update(patch).eq('platform', row.platform)
      if (upErr) return { platform: row.platform, ok: false, previous, error: upErr.message }
      return { platform: row.platform, ok: true, previous, followers: got.count }
    }),
  )

  const syncedAt = new Date().toISOString()
  // A full run (all platforms) restarts the interval; a single-platform Fetch doesn't.
  if (!only) await db.from('app_settings').update({ social_sync_last_run: syncedAt }).eq('id', 1)

  return json({ results, syncedAt })
})
