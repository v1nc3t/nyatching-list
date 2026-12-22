import { TMDBAiredEpisode, compareAiredEpisodes } from '../services/aired-episode'
import { Show, TrackedMedia, isShow, isNotifyEnabled } from '../types'

export const CHECK_AT_HOUR = 12
export const CHECK_AT_MINUTE = 0

export type ReleaseKind = 'new_season' | 'new_episode'

export interface ReleaseNotice {
  kind: ReleaseKind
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

export const nextEpisodeToWatch = (
  show: Show,
  latest: TMDBAiredEpisode,
  seasonEpisodeCount?: number
): TMDBAiredEpisode => {
  // The count only ends a season once a later one airs: TMDB can list too few episodes, and some
  // shows number them across seasons (One Piece S22 starts at 1089)
  if (
    latest.season > show.currentSeason &&
    seasonEpisodeCount &&
    show.currentEpisode >= seasonEpisodeCount
  ) {
    return { season: show.currentSeason + 1, episode: 1 }
  }
  return { season: show.currentSeason, episode: show.currentEpisode + 1 }
}

const hasAired = (latest: TMDBAiredEpisode, target: TMDBAiredEpisode): boolean =>
  compareAiredEpisodes(latest, target) >= 0

export const buildReleaseNotice = (show: Show, next: TMDBAiredEpisode): ReleaseNotice => {
  const isNewSeason = next.season > show.currentSeason
  // A new season names the season too; within a season the episode is enough
  const episodeLabel = isNewSeason ? formatEpisodeLabel(next) : `Episode ${next.episode}`
  const text = `${episodeLabel} is out, check it out!`
  const watchingUrl = show.watchingUrl?.trim() || undefined
  const link = watchingUrl && /^https?:\/\//i.test(watchingUrl) ? watchingUrl : undefined
  const kind: ReleaseKind = isNewSeason ? 'new_season' : 'new_episode'

  return {
    kind,
    title: show.title,
    message: link ? `${text}\n${link}` : text,
    logTitle: show.title,
    logMessage: text,
    watchingUrl,
  }
}

export const decideReleaseAction = (
  show: Show,
  latest: TMDBAiredEpisode | null,
  metaUpdates: Partial<Show>,
  seasonEpisodeCount?: number
): ReleaseCheckResult => {
  if (!latest) {
    return { notify: false, notice: null, updates: metaUpdates, watchNow: false }
  }

  const next = nextEpisodeToWatch(show, latest, seasonEpisodeCount)
  if (!hasAired(latest, next)) {
    return { notify: false, notice: null, updates: metaUpdates, watchNow: false }
  }

  const watchNow = show.status === 'waiting'
  const alreadyTold =
    show.lastNotifiedSeason === next.season && show.lastNotifiedEpisode === next.episode
  if (alreadyTold) {
    return { notify: false, notice: null, updates: metaUpdates, watchNow }
  }

  return {
    notify: true,
    notice: buildReleaseNotice(show, next),
    updates: {
      ...metaUpdates,
      lastNotifiedSeason: next.season,
      lastNotifiedEpisode: next.episode,
    },
    watchNow,
  }
}

/** One alert when a next-up show goes from nothing aired to something aired. */
export const decideNextUpRelease = (
  show: Show,
  latest: TMDBAiredEpisode | null,
  metaUpdates: Partial<Show>
): ReleaseCheckResult => {
  if (show.lastReleaseNotifiedAt || show.awaitingRelease === false) {
    return { notify: false, notice: null, updates: metaUpdates, watchNow: false }
  }
  if (!latest) {
    return {
      notify: false,
      notice: null,
      updates: { ...metaUpdates, awaitingRelease: true },
      watchNow: false,
    }
  }
  if (show.awaitingRelease !== true) {
    return {
      notify: false,
      notice: null,
      updates: { ...metaUpdates, awaitingRelease: false },
      watchNow: false,
    }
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

export const selfCheckReleaseSchedule = (): void => {
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 8, day, hour, minute, 0, 0).getTime()
  const last = at(14, 18)

  if (nextReleaseCheckAt(6, last, at(14, 19)) !== at(15, 0)) throw new Error('interval counts from the last check')
  if (nextReleaseCheckAt(24, undefined, last) !== last) throw new Error('first check is due now')
  if (nextReleaseCheckAt(24, at(20, 0), last) !== last) throw new Error('clock moved back is due now')
  if (nextReleaseCheckAt(-1, last, last) !== null) throw new Error('never is off')
  const retryIn = (checked: number, failed: number, hours: number) =>
    nextReleaseCheckAt(hours, lastCheckAfter(checked, failed, hours, last), last)! - last
  if (retryIn(3, 0, 24) !== 24 * HOUR_MS) throw new Error('a good check waits the full interval')
  if (retryIn(3, 3, 24) !== RETRY_OFFLINE_MS) throw new Error('an offline check retries soon')
  if (retryIn(3, 1, 24) !== RETRY_PARTIAL_MS) throw new Error('a partial failure retries in an hour')

  const blankNext = (over: Partial<Show> = {}): Show => ({
    id: 'n',
    title: 'Show',
    mediaType: 'show',
    status: 'next',
    watchingUrl: '',
    createdAt: 0,
    updatedAt: 0,
    currentSeason: 1,
    currentEpisode: 1,
    ...over,
  })
  const waiting = decideNextUpRelease(blankNext(), null, {})
  if (waiting.notify || waiting.updates.awaitingRelease !== true) throw new Error('unreleased next up waits')
  const burst = decideNextUpRelease(blankNext({ awaitingRelease: true }), { season: 1, episode: 3 }, {})
  if (!burst.notify || !burst.notice?.message.includes('Episode 3')) {
    throw new Error('one notice names the latest episode')
  }
  const again = decideNextUpRelease(
    blankNext({ awaitingRelease: true, lastReleaseNotifiedAt: 1 }),
    { season: 1, episode: 4 },
    {}
  )
  if (again.notify) throw new Error('next up notifies once')
  const aired = decideNextUpRelease(blankNext(), { season: 1, episode: 1 }, {})
  if (aired.notify || aired.updates.awaitingRelease !== false) throw new Error('already airing next up stays quiet')
  if (burst.watchNow) throw new Error('next up stays next up')

  const atE3 = blankNext({ status: 'waiting', currentEpisode: 3 })
  const out = decideReleaseAction(atE3, { season: 1, episode: 4 }, {})
  if (!out.notify || !out.watchNow) throw new Error('new episode alerts and moves to watching')
  if (decideReleaseAction(atE3, { season: 1, episode: 3 }, {}).watchNow) {
    throw new Error('nothing new stays waiting')
  }
  const absolute = blankNext({ status: 'waiting', currentSeason: 22, currentEpisode: 1120 })
  if (!decideReleaseAction(absolute, { season: 22, episode: 1121 }, {}, 60).watchNow) {
    throw new Error('episode numbers above the season count still move to watching')
  }
  const finale = decideReleaseAction({ ...atE3, currentEpisode: 10 }, { season: 2, episode: 1 }, {}, 10)
  if (finale.updates.lastNotifiedSeason !== 2) throw new Error('a finished season continues in the next')
  const told = decideReleaseAction(
    { ...atE3, lastNotifiedSeason: 1, lastNotifiedEpisode: 4 },
    { season: 1, episode: 4 },
    {}
  )
  if (told.notify || !told.watchNow) throw new Error('already alerted still moves to watching')
}

selfCheckReleaseSchedule()
