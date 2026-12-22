import { getAllMedia, getMediaById, updateMedia, addNotificationLog, getSettings, saveSettings } from '../storage'
import { createOsNotification } from '../utils/notify'
import {
  getTMDBDetails,
  getTMDBLatestAired,
  parseTMDBShowInfo,
  getEpisodeCountForSeason,
  TMDBShowInfo,
} from '../services/tmdb'
import { getAnimeShowInfo, linkAnimeShows, prefetchAnime } from '../services/anime'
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
  pickReleases,
  pickReminders,
  releasesSentToday,
  remindersSentToday,
} from './reminder-check'
import { Show, TrackedMedia, isNotifyEnabled, isShow } from '../types'
import { TMDBAiredEpisode, airedEpisodeCountForSeason } from '../services/aired-episode'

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

const resolveShowTotals = (
  show: Show,
  latest: TMDBAiredEpisode | null,
  showInfo: TMDBShowInfo | null
): { totalSeasons?: number; totalEpisodes?: number; seasonEpisodeCount?: number } => {
  const totalSeasons = showInfo?.totalSeasons ?? show.totalSeasons
  const seasonEpisodeCount = showInfo
    ? getEpisodeCountForSeason(showInfo, show.currentSeason)
    : undefined
  const totalEpisodes =
    airedEpisodeCountForSeason(latest, show.currentSeason, seasonEpisodeCount) ?? show.totalEpisodes
  const cappedTotal =
    typeof totalEpisodes === 'number' && totalEpisodes > 0
      ? Math.max(totalEpisodes, show.currentEpisode)
      : totalEpisodes

  return { totalSeasons, totalEpisodes: cappedTotal, seasonEpisodeCount }
}

type PendingRelease = {
  show: Show
  notice: ReleaseNotice
  lastNotifiedSeason: number
  lastNotifiedEpisode: number
}

/** Anime read AniList seasons with TMDB's aired episodes moved onto them; everything else reads TMDB. */
const loadReleaseInfo = async (
  show: Show
): Promise<{ latest: TMDBAiredEpisode | null; info: TMDBShowInfo | null; extra: Partial<Show> } | null> => {
  if (!show.tmdbId) return null
  if (show.anilistIds?.length) {
    const anime = await getAnimeShowInfo(show.anilistIds, show.tmdbId)
    if (!anime) return null
    const grew = anime.anilistIds.length > show.anilistIds.length
    return { latest: anime.info.latestAired, info: anime.info, extra: grew ? { anilistIds: anime.anilistIds } : {} }
  }
  const tmdbData = await getTMDBDetails(show.tmdbId, 'show')
  if (!tmdbData) return null
  const latest = await getTMDBLatestAired(show.tmdbId, tmdbData, show.currentSeason)
  return { latest, info: parseTMDBShowInfo(tmdbData), extra: {} }
}

/** Saves what is new for one show and returns its alert. Throws when the lookup failed. */
const processShowRelease = async (show: Show): Promise<PendingRelease | null> => {
  const loaded = await loadReleaseInfo(show)
  if (!loaded) throw new Error('No answer from TMDB or AniList')

  const { latest, info, extra } = loaded
  const { totalSeasons, totalEpisodes, seasonEpisodeCount } = resolveShowTotals(show, latest, info)
  const totals = { ...extra, ...buildShowMetaUpdates(totalSeasons, totalEpisodes) }
  const decision =
    show.status === 'next'
      ? decideNextUpRelease(show, latest, totals)
      : decideReleaseAction(show, latest, totals, seasonEpisodeCount)

  // Deleted or changed by the user while the lookup ran: their change wins
  const current = await getMediaById(show.id)
  if (
    !current ||
    !isShow(current) ||
    current.status !== show.status ||
    current.currentSeason !== show.currentSeason ||
    current.currentEpisode !== show.currentEpisode
  ) {
    return null
  }

  const { lastNotifiedSeason, lastNotifiedEpisode, ...meta } = decision.updates
  if (decision.watchNow) meta.status = 'watching'
  // Polls run often: only write real changes, a write bumps updatedAt and redraws open pages
  const changed = (Object.keys(meta) as (keyof typeof meta)[]).some(
    (key) => JSON.stringify(meta[key]) !== JSON.stringify(current[key])
  )
  if (changed) await updateMedia({ id: show.id, ...meta })

  return isNotifyEnabled(current) &&
    decision.notify &&
    decision.notice &&
    lastNotifiedSeason !== undefined &&
    lastNotifiedEpisode !== undefined
    ? { show, notice: decision.notice, lastNotifiedSeason, lastNotifiedEpisode }
    : null
}

const runReleaseCheck = async (): Promise<void> => {
  const intervalHours = (await getSettings()).newSeasonCheckIntervalHours ?? 24
  if (intervalHours <= 0) return

  // Picks up anime added since the last run before reading their seasons
  await linkAnimeShows().catch((error) => console.error('[Nyatching] Anime link failed:', error))

  const now = Date.now()
  const all = await getAllMedia()
  const pending: PendingRelease[] = []
  const checked = all.filter(isReleaseCheckShow)
  let failed = 0
  // One AniList request for up to 50 entries and one ARM request for up to 100, instead of one per anime
  await prefetchAnime(checked.flatMap((show) => show.anilistIds ?? []))
  for (const show of checked) {
    try {
      const found = await processShowRelease(show)
      if (found) pending.push(found)
    } catch (err) {
      failed++
      console.error(`[Nyatching] Error processing show "${show.title}":`, err)
    }
  }

  const toasts = new Set(
    pickReleases(
      pending.map((item) => item.show),
      releasesSentToday(all, now)
    ).map((show) => show.id)
  )
  for (const item of pending) {
    const toast = toasts.has(item.show.id)
    // Past the daily limit a next up show is still next up, so a later check alerts it.
    // A waiting show has moved to watching and is not checked again, so it is logged now.
    if (!toast && item.show.status === 'next') continue
    await sendNotice(item.show, item.notice, buildReleaseNotificationId(item.show.id), toast)
    await updateMedia({
      id: item.show.id,
      lastNotifiedSeason: item.lastNotifiedSeason,
      lastNotifiedEpisode: item.lastNotifiedEpisode,
      ...(toast ? { lastReleaseNotifiedAt: now } : {}),
    })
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

export const checkReminders = async (): Promise<void> => {
  const intervalHours = (await getSettings()).reminderIntervalHours ?? -1
  if (intervalHours <= 0) return

  const now = Date.now()
  const all = await getAllMedia()
  const due = all.filter((item) => isReminderDue(item, intervalHours, now))
  for (const item of pickReminders(due, remindersSentToday(all, now))) {
    const notice = buildReminderNotice(item)
    await addNotificationLog({
      showId: notice.showId,
      title: notice.logTitle,
      message: notice.logMessage,
      posterPath: notice.posterPath,
      watchingUrl: notice.watchingUrl,
    })
    const shown = await createOsNotification({
      id: buildReleaseNotificationId(notice.showId),
      title: notice.title,
      message: notice.message,
    })
    if (!shown) {
      console.error('[Nyatching List] OS notification was not shown for', item.title)
    }
    await updateMedia({
      id: item.id,
      lastRemindedAt: now,
      lastActivityAt: item.lastActivityAt ?? item.updatedAt,
    })
  }
  await saveSettings({ lastReminderCheckAt: now })
}
