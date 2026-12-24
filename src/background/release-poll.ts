import { getAllMedia, editMedia, addNotificationLog, getSettings, saveSettings } from '../storage'
import { createOsNotification } from '../utils/notify'
import { completeShowInfo, getTMDBDetails, TMDBShowInfo } from '../services/tmdb'
import { getAnimeShowInfo, isUnchanged, linkAnimeShows, prefetchAnime, moveUpdates } from '../services/anime'
import { lastAiredIn } from '../services/show-info'
import {
  decideNextUpRelease,
  decideReleaseAction,
  isReleaseCheckShow,
  lastCheckAfter,
  buildShowMetaUpdates,
  ReleaseNotice,
} from './release-check'
import {
  buildReminderNotice,
  isReminderDue,
  RELEASES_PER_DAY,
  pickReminders,
  releasesSentToday,
  remindersSentToday,
} from './reminder-check'
import { Show, TrackedMedia, isNotifyEnabled, isShow } from '../types'

export const RELEASE_NOTIFICATION_PREFIX = 'nyatching_rel_'

export const buildReleaseNotificationId = (showId: string): string =>
  `${RELEASE_NOTIFICATION_PREFIX}${encodeURIComponent(showId)}_${Date.now()}`

export const parseReleaseNotificationShowId = (notificationId: string): string | null => {
  const prefixes = [RELEASE_NOTIFICATION_PREFIX, 'nyatching_stall_', 'nyatching_rel:']
  const prefix = prefixes.find((p) => notificationId.startsWith(p))
  if (!prefix) return null
  const rest = notificationId.slice(prefix.length)
  const sep = Math.max(rest.lastIndexOf('_'), rest.lastIndexOf(':'))
  if (sep <= 0) return null
  try {
    return decodeURIComponent(rest.slice(0, sep))
  } catch {
    return null
  }
}

/** Always logged in the notification list; the desktop alert only when toast is true. */
const sendNotice = async (
  media: TrackedMedia,
  notice: ReleaseNotice,
  id: string,
  toast: boolean
): Promise<void> => {
  await addNotificationLog({
    showId: media.id,
    title: notice.logTitle,
    message: notice.logMessage,
    posterPath: media.posterPath,
    watchingUrl: notice.watchingUrl,
  })
  if (!toast) return
  const shown = await createOsNotification({
    id,
    title: notice.title,
    message: notice.message,
  })
  if (!shown) {
    console.error('[Nyatching List] OS notification was not shown for', media.title)
  }
}

type ReleaseInfo = { info: TMDBShowInfo | null; updates: Partial<Show> }

/**
 * Anime read AniList seasons with TMDB's aired episodes moved onto them; everything else reads TMDB.
 * `updates` holds new seasons, or progress moved to other seasons. null when a lookup failed.
 */
const loadReleaseInfo = async (show: Show): Promise<ReleaseInfo | null> => {
  if (!show.tmdbId) return null
  if (!show.anilistIds?.length) {
    const details = await getTMDBDetails(show.tmdbId, 'show')
    return details && { info: await completeShowInfo(show.tmdbId, details), updates: {} }
  }
  const link = await getAnimeShowInfo(show.anilistIds, show.tmdbId)
  if (!link) return null
  const moved = await moveUpdates(show, link)
  if (moved !== null) return moved ?? null
  return { info: link.info, updates: { anilistIds: link.anilistIds } }
}

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Checks one show and saves what is new. Resolves to whether a desktop alert was sent. */
const processShowRelease = async (show: Show, canToast: boolean, now: number): Promise<boolean> => {
  const loaded = await loadReleaseInfo(show)
  if (!loaded) throw new Error('No answer from TMDB or AniList')

  const { info } = loaded
  const moved: Show = { ...show, ...loaded.updates }
  const aired = info ? lastAiredIn(info, moved.currentSeason) : undefined
  const totals = {
    ...loaded.updates,
    ...buildShowMetaUpdates(info?.totalSeasons, aired && Math.max(aired, moved.currentEpisode)),
  }
  const decision =
    show.status === 'next'
      ? decideNextUpRelease(moved, info?.latestAired ?? null, totals)
      : decideReleaseAction(moved, info, totals)

  let notice: ReleaseNotice | null = null
  let toast = false
  const saved = await editMedia(show.id, (current) => {
    // Changed by the user while the lookup ran: their change wins
    if (!isShow(current) || !isUnchanged(current, show)) return null
    if (isNotifyEnabled(current)) notice = decision.notice
    toast = Boolean(notice) && canToast
    // Past the daily limit a next up show is still next up, so a later check alerts it.
    // A waiting show moves to watching and is not checked again, so it is logged now.
    if (!toast && show.status === 'next') notice = null
    const updates: Partial<Show> = {
      ...decision.updates,
      ...(decision.watchNow ? { status: 'watching' } : {}),
      ...(toast ? { lastReleaseNotifiedAt: now } : {}),
    }
    if (!notice) {
      delete updates.lastNotifiedSeason
      delete updates.lastNotifiedEpisode
    }
    // Polls run often: only write real changes, a write bumps updatedAt and redraws open pages
    const changed = (Object.keys(updates) as (keyof Show)[]).some((key) => !isSame(updates[key], current[key]))
    if (!changed) return null
    // Only a move to watching counts as activity for reminders
    return decision.watchNow ? updates : { ...updates, lastActivityAt: current.lastActivityAt ?? current.updatedAt }
  })
  // Saved together with the status first, so a browser closed here cannot alert the same episode twice
  if (!saved || !notice) return false
  await sendNotice(saved, notice, buildReleaseNotificationId(show.id), toast)
  return toast
}

const runReleaseCheck = async (): Promise<void> => {
  const intervalHours = (await getSettings()).newSeasonCheckIntervalHours ?? 24
  if (intervalHours <= 0) return

  // Picks up anime added since the last run before reading their seasons
  await linkAnimeShows().catch((error) => console.error('[Nyatching] Anime link failed:', error))

  const now = Date.now()
  const all = await getAllMedia()
  const checked = all.filter(isReleaseCheckShow).sort((a, b) => a.id.localeCompare(b.id))
  let failed = 0
  let sent = releasesSentToday(all, now)
  // One AniList request for up to 50 entries and one ARM request for up to 100, instead of one per anime
  await prefetchAnime(checked.flatMap((show) => show.anilistIds ?? []))
  for (const show of checked) {
    try {
      if (await processShowRelease(show, sent < RELEASES_PER_DAY, now)) sent++
    } catch (err) {
      failed++
      console.error(`[Nyatching] Error processing show "${show.title}":`, err)
    }
  }

  await saveSettings({
    lastReleaseCheckAt: lastCheckAfter(checked.length, failed, intervalHours, now),
  })
}

let checking: Promise<void> | null = null

/** Startup, install and the alarm can overlap; they share one run so nothing alerts twice. */
export const checkShowReleases = (): Promise<void> => {
  checking ??= runReleaseCheck().finally(() => {
    checking = null
  })
  return checking
}

const runReminderCheck = async (): Promise<void> => {
  const intervalHours = (await getSettings()).reminderIntervalHours ?? -1
  if (intervalHours <= 0) return

  const now = Date.now()
  const all = await getAllMedia()
  const due = all.filter((item) => isReminderDue(item, intervalHours, now))
  for (const item of pickReminders(due, remindersSentToday(all, now))) {
    // Deleted or updated since the list was read: nothing to remind about
    const saved = await editMedia(item.id, (current) =>
      isReminderDue(current, intervalHours, now)
        ? { lastRemindedAt: now, lastActivityAt: current.lastActivityAt ?? current.updatedAt }
        : null
    )
    if (saved) await sendNotice(saved, buildReminderNotice(saved), buildReleaseNotificationId(saved.id), true)
  }
  await saveSettings({ lastReminderCheckAt: now })
}

let reminding: Promise<void> | null = null

/** Shared like the episode check: startup and the alarm can overlap. */
export const checkReminders = (): Promise<void> => {
  reminding ??= runReminderCheck().finally(() => {
    reminding = null
  })
  return reminding
}
