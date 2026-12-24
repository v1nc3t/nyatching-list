import { TMDBAiredEpisode, compareAiredEpisodes } from '../services/aired-episode'
import { TMDBShowInfo, episodeAfter, isUnairedStart } from '../services/show-info'
import { Show, TrackedMedia, isShow, isNotifyEnabled } from '../types'

export const CHECK_AT_HOUR = 12
export const CHECK_AT_MINUTE = 0

export interface ReleaseNotice {
  title: string
  message: string
  logTitle: string
  logMessage: string
  watchingUrl?: string
}

export interface ReleaseCheckResult {
  notify: boolean
  notice: ReleaseNotice | null
  updates: Partial<Show>
  /** Waiting show whose next episode is out: move it to watching. */
  watchNow: boolean
}

/** Waiting shows are checked even with Notify off, so they can still move to watching. */
export const isReleaseCheckShow = (media: TrackedMedia): media is Show =>
  isShow(media) &&
  Boolean(media.tmdbId) &&
  (media.status === 'waiting' || (media.status === 'next' && isNotifyEnabled(media)))

export const notifyAtOnDate = (now: number = Date.now()): number => {
  const date = new Date(now)
  date.setHours(CHECK_AT_HOUR, CHECK_AT_MINUTE, 0, 0)
  return date.getTime()
}

/** Next local noon (tomorrow if noon has already passed today). */
export const nextNotifyAt = (now: number = Date.now()): number => {
  const todaySlot = notifyAtOnDate(now)
  if (todaySlot > now) return todaySlot
  const tomorrow = new Date(todaySlot)
  tomorrow.setDate(tomorrow.getDate() + 1)
  return tomorrow.getTime()
}

const HOUR_MS = 60 * 60 * 1000

/** When the next poll is due, now if none ran yet. null when polling is off. */
export const nextReleaseCheckAt = (
  intervalHours: number,
  lastCheckAt: number | undefined,
  now: number = Date.now()
): number | null => {
  if (intervalHours <= 0) return null
  const last = lastCheckAt ?? 0
  // A last check in the future means the clock was moved back
  return last > 0 && last <= now ? last + intervalHours * HOUR_MS : now
}

const RETRY_OFFLINE_MS = HOUR_MS / 12
const RETRY_PARTIAL_MS = HOUR_MS

/**
 * The time to store as the last check. After failures it is moved back so the next poll comes
 * early: in 5 minutes when every show failed (no network yet), in an hour when some did.
 */
export const lastCheckAfter = (
  checked: number,
  failed: number,
  intervalHours: number,
  now: number
): number => {
  if (failed === 0) return now
  const retry = failed === checked ? RETRY_OFFLINE_MS : RETRY_PARTIAL_MS
  return now - Math.max(0, intervalHours * HOUR_MS - retry)
}

export const buildShowMetaUpdates = (
  totalSeasons: number | undefined,
  totalEpisodes: number | undefined
): Partial<Show> => {
  const updates: Partial<Show> = {}
  if (typeof totalSeasons === 'number' && totalSeasons > 0) {
    updates.totalSeasons = totalSeasons
  }
  if (typeof totalEpisodes === 'number' && totalEpisodes > 0) {
    updates.totalEpisodes = totalEpisodes
  }
  return updates
}

export const formatEpisodeLabel = (latest: TMDBAiredEpisode): string =>
  `Season ${latest.season} Episode ${latest.episode}`

export const buildReleaseNotice = (show: Show, next: TMDBAiredEpisode): ReleaseNotice => {
  const isNewSeason = next.season > show.currentSeason
  // A new season names the season too; within a season the episode is enough
  const episodeLabel = isNewSeason ? formatEpisodeLabel(next) : `Episode ${next.episode}`
  const text = `${episodeLabel} is out, check it out!`
  const watchingUrl = show.watchingUrl?.trim() || undefined
  const link = watchingUrl && /^https?:\/\//i.test(watchingUrl) ? watchingUrl : undefined

  return {
    title: show.title,
    message: link ? `${text}\n${link}` : text,
    logTitle: show.title,
    logMessage: text,
    watchingUrl,
  }
}

const quiet = (updates: Partial<Show>): ReleaseCheckResult => ({
  notify: false,
  notice: null,
  updates,
  watchNow: false,
})

/** A waiting show moves to watching exactly when an episode after its progress is out. */
export const decideReleaseAction = (
  show: Show,
  info: TMDBShowInfo | null,
  metaUpdates: Partial<Show>
): ReleaseCheckResult => {
  const at = { season: show.currentSeason, episode: show.currentEpisode }
  if (isUnairedStart(at, info)) return quiet({ ...metaUpdates, awaitingRelease: true })
  const latest = info?.latestAired
  if (!info || !latest) return quiet(metaUpdates)

  // Waiting for its own episode, not the one after it
  const next = show.awaitingRelease ? at : episodeAfter(at, info)
  if (compareAiredEpisodes(latest, next) < 0) return quiet(metaUpdates)

  const alreadyTold = show.lastNotifiedSeason === next.season && show.lastNotifiedEpisode === next.episode
  return {
    notify: !alreadyTold,
    notice: alreadyTold ? null : buildReleaseNotice(show, next),
    updates: {
      ...metaUpdates,
      awaitingRelease: undefined,
      lastNotifiedSeason: next.season,
      lastNotifiedEpisode: next.episode,
    },
    watchNow: true,
  }
}

/** One alert when a next-up show goes from nothing aired to something aired. */
export const decideNextUpRelease = (
  show: Show,
  latest: TMDBAiredEpisode | null,
  metaUpdates: Partial<Show>
): ReleaseCheckResult => {
  if (show.lastReleaseNotifiedAt || show.awaitingRelease === false) {
    return quiet(metaUpdates)
  }
  if (!latest) {
    return quiet({ ...metaUpdates, awaitingRelease: true })
  }
  if (show.awaitingRelease !== true) {
    return quiet({ ...metaUpdates, awaitingRelease: false })
  }
  return {
    notify: true,
    notice: buildReleaseNotice(show, latest),
    updates: {
      ...metaUpdates,
      lastNotifiedSeason: latest.season,
      lastNotifiedEpisode: latest.episode,
    },
    watchNow: false,
  }
}
