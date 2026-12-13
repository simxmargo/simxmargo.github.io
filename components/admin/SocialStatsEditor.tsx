'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { BarChart3, AlertTriangle, Check, RefreshCw, Lock } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import {
  saveSocial,
  syncSocials,
  readSyncSettings,
  saveSyncSettings,
  SYNC_INTERVALS,
  type SyncInterval,
  type SyncSettings,
} from '@/lib/admin/resources/socials'
import { useAdminResource, adminKeys, type AdminFetchError } from '@/lib/admin/queries'
import type { Platform, SocialStat } from '@/lib/mediakit-types'
import { formatCount } from '@/lib/mediakit-types'
import { BrandGlyph, BRAND_META } from '@/components/icons/BrandGlyph'
import { StatRowsSkeleton } from '@/components/admin/Skeleton'

// Private admin editor for per-platform social stats shown on the public kit.
// Reads /api/admin/socials via the shared admin query cache → one card per
// platform; per-card PUT saves a single platform. Manual is the source of truth.
//
// AUTO-SYNC: TikTok, Instagram and Facebook follower counts are pulled from
// ScrapeCreators by the `sync-socials` Edge Function — on the admin's schedule
// (toggle + interval in app_settings; pg_cron ticks hourly, migration 0021) and on
// demand from the buttons here. Other platforms stay manual.
const FETCHABLE = new Set<string>(['tiktok', 'instagram', 'facebook'])

type SyncNote = { ok: boolean; text: string }

const INTERVAL_LABELS: Record<SyncInterval, string> = {
  6: 'Every 6 hours',
  12: 'Every 12 hours',
  24: 'Daily',
  48: 'Every 2 days',
  168: 'Weekly',
}
const CREDITS_PER_RUN = 3

function formatSyncedAt(iso: string | null | undefined): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'never'
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

// Editable card row. We extend SocialStat with a UI-only `visible` flag (the
// public kit hides non-visible platforms) so the editor can toggle it locally.
interface SocialRow extends SocialStat {
  visible: boolean
  source?: string // 'manual' | 'api' — integration provenance
  syncedAt?: string | null
}

type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'unconfigured'

const PLATFORM_LABELS: Record<Platform, string> = {
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
  youtube: 'YouTube',
  x: 'X',
  twitch: 'Twitch',
}

function platformLabel(platform: string): string {
  if (platform in PLATFORM_LABELS) return PLATFORM_LABELS[platform as Platform]
  return platform.charAt(0).toUpperCase() + platform.slice(1)
}

// Parse a numeric input to `number | null` (empty string ⇒ null, never NaN).
function toNum(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

// Same as toNum but never null — followers is a required non-null number.
function toFollowers(value: string): number {
  return toNum(value) ?? 0
}

// Normalize the /api/admin/socials GET payload → editable rows.
function normalizeRows(data: unknown): SocialRow[] {
  const list = Array.isArray(data) ? (data as Partial<SocialRow>[]) : []
  return list.map((s) => ({
    platform: (s.platform ?? 'instagram') as Platform,
    handle: s.handle ?? '',
    profileUrl: s.profileUrl ?? '',
    followers: typeof s.followers === 'number' ? s.followers : 0,
    avgViews: typeof s.avgViews === 'number' ? s.avgViews : null,
    engagementRate: typeof s.engagementRate === 'number' ? s.engagementRate : null,
    growth30d: typeof s.growth30d === 'number' ? s.growth30d : null,
    history: Array.isArray(s.history) ? s.history : [],
    visible: s.visible !== false,
    source: typeof s.source === 'string' ? s.source : 'manual',
    syncedAt: typeof s.syncedAt === 'string' ? s.syncedAt : null,
  }))
}

export function SocialStatsEditor() {
  const q = useAdminResource<unknown>('socials')
  const qc = useQueryClient()
  const [rows, setRows] = useState<SocialRow[]>([])
  const [saveState, setSaveState] = useState<Record<string, SaveState>>({})
  // 'all' while the header button runs, a platform while its Fetch runs, else null.
  const [syncing, setSyncing] = useState<string | null>(null)
  const [syncNotes, setSyncNotes] = useState<Record<string, SyncNote>>({})
  const [syncError, setSyncError] = useState<string | null>(null)
  const [settings, setSettings] = useState<SyncSettings | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)

  useEffect(() => {
    readSyncSettings()
      .then(setSettings)
      .catch((e) => setSettingsError(e instanceof Error ? e.message : 'Could not load auto-sync settings.'))
  }, [])

  // Optimistic: flip locally, write, roll back on failure.
  async function updateSettings(patch: { enabled?: boolean; everyHours?: SyncInterval }) {
    if (!settings) return
    const before = settings
    setSettings({ ...settings, ...patch })
    setSettingsError(null)
    try {
      await saveSyncSettings(patch)
    } catch (e) {
      setSettings(before)
      setSettingsError(e instanceof Error ? e.message : 'Could not save auto-sync settings.')
    }
  }

  // Seed editable rows from the cached query data.
  useEffect(() => {
    if (!q.data) return
    setRows(normalizeRows(q.data))
  }, [q.data])

  function patchRow(platform: string, patch: Partial<SocialRow>) {
    setRows((prev) => prev.map((r) => (r.platform === platform ? { ...r, ...patch } : r)))
    setSaveState((prev) => (prev[platform] && prev[platform] !== 'saving' ? { ...prev, [platform]: 'idle' } : prev))
  }

  async function saveRow(row: SocialRow, e: FormEvent) {
    e.preventDefault()
    setSaveState((prev) => ({ ...prev, [row.platform]: 'saving' }))
    try {
      // Direct Supabase write through the authenticated admin session (RLS-gated).
      await saveSocial(row.platform, {
        handle: row.handle,
        profileUrl: row.profileUrl,
        followers: row.followers,
        avgViews: row.avgViews,
        engagementRate: row.engagementRate,
        growth30d: row.growth30d,
        isVisible: row.visible,
      })
      setSaveState((prev) => ({ ...prev, [row.platform]: 'saved' }))
      qc.invalidateQueries({ queryKey: adminKeys.socials })
    } catch (err) {
      // supabaseBrowser is null when env isn't set → keep the "unconfigured" UI.
      const unconfigured = err instanceof Error && err.message === 'Studio is not configured.'
      setSaveState((prev) => ({ ...prev, [row.platform]: unconfigured ? 'unconfigured' : 'error' }))
    }
  }

  // Pull live counts now. Only the synced rows are patched locally, so unsaved edits
  // in other cards survive; the cache is marked stale (no refetch → no reseed).
  async function runSync(platform?: string) {
    setSyncing(platform ?? 'all')
    setSyncError(null)
    try {
      const results = await syncSocials(platform)
      const now = new Date().toISOString()
      const notes: Record<string, SyncNote> = {}
      for (const r of results) {
        notes[r.platform] = r.ok
          ? { ok: true, text: `Updated to ${(r.followers ?? 0).toLocaleString()}` }
          : { ok: false, text: r.error ?? 'Could not read the count.' }
      }
      setSyncNotes((prev) => ({ ...prev, ...notes }))
      setRows((prev) =>
        prev.map((row) => {
          const r = results.find((x) => x.platform === row.platform)
          return r?.ok && typeof r.followers === 'number'
            ? { ...row, followers: r.followers, source: 'api', syncedAt: now }
            : row
        }),
      )
      qc.invalidateQueries({ queryKey: adminKeys.socials, refetchType: 'none' })
      if (!platform) setSettings((prev) => (prev ? { ...prev, lastRun: now } : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not sync follower counts.'
      if (platform) setSyncNotes((prev) => ({ ...prev, [platform]: { ok: false, text: msg } }))
      else setSyncError(msg)
    } finally {
      setSyncing(null)
    }
  }

  const nextRun =
    settings?.enabled && settings.lastRun
      ? new Date(Date.parse(settings.lastRun) + settings.everyHours * 3_600_000).toISOString()
      : null
  const creditsPerMonth = settings ? Math.round((CREDITS_PER_RUN * 30 * 24) / settings.everyHours) : 0

  const lastSynced = rows
    .filter((r) => FETCHABLE.has(r.platform) && r.syncedAt)
    .map((r) => r.syncedAt as string)
    .sort()
    .pop()

  const totalReach = rows.reduce((sum, r) => sum + (r.visible ? r.followers : 0), 0)
  const ready = !q.isLoading && !q.isError
  const loadError = q.error ? q.error.message : 'Could not load social stats.'
  const hasFetchable = rows.some((r) => FETCHABLE.has(r.platform))

  return (
    <>
      <header className="main-head">
        <div>
          <h1 className="page-title display">Social stats</h1>
          <p className="page-sub">
            Numbers shown on your public kit. TikTok, Instagram &amp; Facebook followers can update by themselves.
          </p>
        </div>
        <div className="head-aside">
          {ready && hasFetchable && (
            <div className="head-fetch">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings?.enabled ?? false}
                  aria-label="Auto-sync follower counts"
                  disabled={!settings}
                  onClick={() => settings && updateSettings({ enabled: !settings.enabled })}
                  className="switch"
                >
                  <span className="switch-knob" />
                </button>
                <span className="flabel" style={{ margin: 0 }}>
                  Auto-sync {settings ? (settings.enabled ? 'on' : 'off') : ''}
                </span>
              </div>
              <select
                className="select"
                aria-label="How often to sync"
                disabled={!settings?.enabled}
                value={settings?.everyHours ?? 24}
                onChange={(e) => updateSettings({ everyHours: Number(e.target.value) as SyncInterval })}
              >
                {SYNC_INTERVALS.map((h) => (
                  <option key={h} value={h}>
                    {INTERVAL_LABELS[h]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={syncing !== null}
                onClick={() => runSync()}
              >
                <RefreshCw size={15} aria-hidden="true" /> {syncing === 'all' ? 'Syncing…' : 'Sync now'}
              </button>
              <p className="head-note">
                Last synced {formatSyncedAt(settings?.lastRun ?? lastSynced)}
                {settings?.enabled && nextRun ? ` · next ~${formatSyncedAt(nextRun)}` : ''}
                {settings?.enabled ? ` · ${CREDITS_PER_RUN} credits a run (~${creditsPerMonth}/month)` : ''}
              </p>
              {settingsError && (
                <p className="head-note" role="alert" style={{ color: 'var(--danger)' }}>
                  {settingsError}
                </p>
              )}
            </div>
          )}
          {ready && rows.length > 0 && (
            <div className="reach-card">
              <div className="flabel">Total reach</div>
              <div className="display reach-val">
                <BarChart3 size={17} aria-hidden="true" style={{ color: 'var(--accent)' }} />
                {formatCount(totalReach)}
              </div>
              <div className="reach-sub">
                {totalReach.toLocaleString()} followers · visible only
              </div>
            </div>
          )}
        </div>
      </header>

      {syncError && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={18} className="shrink-0" aria-hidden="true" />
          <span>{syncError}</span>
        </div>
      )}

      {q.isLoading && <StatRowsSkeleton />}

      {q.isError && (
        <div className="banner banner-error" role="alert">
          <AlertTriangle size={18} className="shrink-0" aria-hidden="true" />
          <span>
            Couldn’t load social stats. {loadError}
            {(q.error as AdminFetchError | null)?.status === 503 && ' Saving needs SUPABASE_SERVICE_ROLE_KEY set on the server.'}
          </span>
          <button type="button" className="btn btn-ghost" style={{ marginLeft: 12 }} onClick={() => q.refetch()}>
            Retry
          </button>
        </div>
      )}

      {ready && rows.length === 0 && <div className="empty">No platforms yet.</div>}

      {ready && rows.length > 0 && (
        <div className="stack">
          {rows.map((row) => {
            const state = saveState[row.platform] ?? 'idle'
            const fetchable = FETCHABLE.has(row.platform)
            const note = syncNotes[row.platform]
            const brand = BRAND_META[row.platform as keyof typeof BRAND_META]
            return (
              <form
                key={row.platform}
                onSubmit={(e) => saveRow(row, e)}
                className="card"
                style={brand ? { borderLeft: `3px solid ${brand.color}` } : undefined}
              >
                <div className="card-head" style={{ justifyContent: 'space-between' }}>
                  <div className="flex items-center gap-3">
                    <span
                      className="ico-badge"
                      style={brand ? { background: `color-mix(in srgb, ${brand.color} 16%, transparent)`, color: brand.color } : undefined}
                    >
                      <BrandGlyph platform={row.platform} size={18} colored={false} />
                    </span>
                    <div>
                      <h2 className="card-title">{platformLabel(row.platform)}</h2>
                      <span className={fetchable ? 'pill' : 'pill pill-muted'} style={{ marginTop: 4 }}>
                        {fetchable ? 'Auto-synced daily' : (
                          <>
                            <Lock size={10} aria-hidden="true" style={{ marginRight: 4, verticalAlign: '-1px' }} />
                            Manual only
                          </>
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={`pill ${row.visible ? 'pill-accent' : ''}`}>
                      {row.visible ? 'Visible' : 'Hidden'}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={row.visible}
                      aria-label={`Show ${platformLabel(row.platform)} on the public kit`}
                      onClick={() => patchRow(row.platform, { visible: !row.visible })}
                      className="switch"
                    >
                      <span className="switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="card-body grid2">
                  <div className="field col-span">
                    <label htmlFor={`${row.platform}-handle`} className="flabel">
                      Handle
                    </label>
                    {/* "@" shown as a fixed prefix so every platform reads "@handle"
                        the same way; the value is stored BARE (the @ is stripped on
                        input + again on save), so TikTok/Instagram can't drift apart. */}
                    <div style={{ position: 'relative' }}>
                      <span
                        aria-hidden="true"
                        style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', opacity: 0.5, pointerEvents: 'none' }}
                      >
                        @
                      </span>
                      <input
                        id={`${row.platform}-handle`}
                        type="text"
                        className="input"
                        style={{ paddingLeft: 26 }}
                        value={row.handle.replace(/^@+/, '')}
                        onChange={(e) => patchRow(row.platform, { handle: e.target.value.replace(/^@+/, '') })}
                        placeholder="username"
                      />
                    </div>
                  </div>

                  {/* Followers — the focal metric + the per-platform fetch affordance. */}
                  <div className="field col-span">
                    <div className="field-row">
                      <label htmlFor={`${row.platform}-followers`} className="flabel">
                        Followers
                      </label>
                      {fetchable ? (
                        <button
                          type="button"
                          className="chip-btn"
                          disabled={syncing !== null}
                          onClick={() => runSync(row.platform)}
                        >
                          <RefreshCw size={12} aria-hidden="true" />{' '}
                          {syncing === row.platform || syncing === 'all' ? 'Fetching…' : 'Fetch'}
                        </button>
                      ) : (
                        <span className="chip-muted">
                          <Lock size={11} aria-hidden="true" /> Manual only
                        </span>
                      )}
                    </div>
                    <input
                      id={`${row.platform}-followers`}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      className="input"
                      value={String(row.followers)}
                      onChange={(e) => patchRow(row.platform, { followers: toFollowers(e.target.value) })}
                    />
                    {fetchable && (
                      <p className="head-note" role={note && !note.ok ? 'alert' : undefined} style={note && !note.ok ? { color: 'var(--danger)' } : undefined}>
                        {note ? note.text : `Last synced ${formatSyncedAt(row.syncedAt)}`}
                      </p>
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor={`${row.platform}-avgviews`} className="flabel">
                      Avg views
                    </label>
                    <input
                      id={`${row.platform}-avgviews`}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      className="input"
                      value={row.avgViews == null ? '' : String(row.avgViews)}
                      onChange={(e) => patchRow(row.platform, { avgViews: toNum(e.target.value) })}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor={`${row.platform}-engagement`} className="flabel">
                      Engagement rate (%)
                    </label>
                    <input
                      id={`${row.platform}-engagement`}
                      type="number"
                      inputMode="decimal"
                      step="0.1"
                      className="input"
                      value={row.engagementRate == null ? '' : String(row.engagementRate)}
                      onChange={(e) => patchRow(row.platform, { engagementRate: toNum(e.target.value) })}
                    />
                  </div>

                  <div className="field col-span">
                    <label htmlFor={`${row.platform}-growth`} className="flabel">
                      Growth 30d (%)
                    </label>
                    <input
                      id={`${row.platform}-growth`}
                      type="number"
                      inputMode="decimal"
                      step="0.1"
                      className="input"
                      value={row.growth30d == null ? '' : String(row.growth30d)}
                      onChange={(e) => patchRow(row.platform, { growth30d: toNum(e.target.value) })}
                    />
                  </div>
                </div>

                {state === 'unconfigured' && (
                  <div className="banner banner-warn" role="alert" style={{ marginTop: 18 }}>
                    <AlertTriangle size={18} className="shrink-0" aria-hidden="true" />
                    <span>Saving needs SUPABASE_SERVICE_ROLE_KEY set on the server.</span>
                  </div>
                )}

                {state === 'error' && (
                  <div className="banner banner-error" role="alert" style={{ marginTop: 18 }}>
                    <AlertTriangle size={18} className="shrink-0" aria-hidden="true" />
                    <span>Couldn’t save. Please try again.</span>
                  </div>
                )}

                <div className="flex items-center gap-3" style={{ marginTop: 18 }}>
                  <button type="submit" disabled={state === 'saving'} className="btn btn-primary">
                    {state === 'saving' ? 'Saving…' : 'Save'}
                  </button>
                  {state === 'saved' && (
                    <span className="save-ok">
                      <Check size={15} aria-hidden="true" />
                      Saved
                    </span>
                  )}
                </div>
              </form>
            )
          })}
        </div>
      )}
    </>
  )
}
