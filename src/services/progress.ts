import { MediaStatus, Movie, Show, TrackedMedia, isMovie, isShow } from '../types'
import { editMedia, updateMedia } from '../storage'
import {
  getTMDBShowInfo,
  completedProgressFromShowInfo,
  savedCompletedProgress,
  resolveCompletedMovieProgress,
  TMDBShowInfo,
} from './tmdb'
import { firstEpisodeOf, isUnairedStart, lastAiredIn, statusAfterShowProgress } from './show-info'
import { getAnimeShowInfo, prefetchAnime } from './anime'

// Progress steps shared by the dashboard cards and the popup quick list

// Short, so a dashboard left open for days does not judge progress by old episodes
const CACHE_MS = 5 * 60 * 1000
const showInfoCache = new Map<string, { info: TMDBShowInfo; at: number }>()

/** Anime use AniList seasons; never fall back to TMDB's own seasons, their numbers differ. */
export const loadShowInfo = async (show: Show): Promise<TMDBShowInfo | null> => {
  const tmdbId = show.tmdbId
  if (!tmdbId) return null
  const anime = show.anilistIds?.length ? show.anilistIds : null
  const key = anime ? `anilist:${anime.join()}` : `tmdb:${tmdbId}`
  const cached = showInfoCache.get(key)
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.info
  try {
    const info = anime ? (await getAnimeShowInfo(anime, tmdbId))?.info ?? null : await getTMDBShowInfo(tmdbId)
    if (info) showInfoCache.set(key, { info, at: Date.now() })
    return info
  } catch {
    return null
  }
}

/** Highest episode the steppers allow. undefined when the season's end is unknown. */
export const episodeCap = (show: Show, info: TMDBShowInfo | null): number | undefined => {
  if (!info) return show.totalEpisodes || undefined
  const aired = lastAiredIn(info, show.currentSeason)
  return aired && Math.max(aired, show.currentEpisode)
}

/** Changes for one press of an episode button. */
export const episodeStep = (show: Show, delta: number, info: TMDBShowInfo | null): Partial<Show> => {
  const season = show.currentSeason < 1 && delta > 0 ? 1 : show.currentSeason
  const cap = episodeCap({ ...show, currentSeason: season }, info)
  // Older versions started a season at 1 where TMDB starts it at, say, 1089
  const first = info ? firstEpisodeOf(info.seasons, season) : 1
  const from = show.currentEpisode > 0 && show.currentEpisode < first ? first - 1 + show.currentEpisode : show.currentEpisode
  let nextEpisode = Math.max(show.status === 'next' ? 0 : 1, from + delta)
  // Nothing of this season is out, so there is nothing further to have watched
  const unaired = info?.latestAired && info.latestAired.season < season
  const limit = cap ?? (unaired ? from : undefined)
  if (limit !== undefined) nextEpisode = Math.min(nextEpisode, limit)

  // No answer from TMDB or AniList: at the last known episode, wait. If more is out, the release
  // check moves it back to watching; completed would never be checked again.
  const waitOffline =
    !info && show.tmdbId && show.status !== 'dropped' && nextEpisode !== show.currentEpisode && nextEpisode === cap
  const status = waitOffline
    ? 'waiting'
    : statusAfterShowProgress({
        status: show.status,
        season: show.currentSeason,
        episode: show.currentEpisode,
        nextSeason: season,
        nextEpisode,
        info,
      })
  return { currentSeason: season, currentEpisode: nextEpisode, status, ...(cap ? { totalEpisodes: cap } : {}) }
}

/** Changes for one press of a season button. A season starts at its first episode. */
export const seasonStep = (show: Show, delta: number, info: TMDBShowInfo | null): Partial<Show> => {
  const floor = show.status === 'next' ? 0 : 1
  let nextSeason = Math.max(floor, show.currentSeason + delta)
  const totalSeasons = info?.totalSeasons ?? show.totalSeasons
  if (totalSeasons && totalSeasons > 0) nextSeason = Math.min(nextSeason, Math.max(totalSeasons, show.currentSeason))
  // At the first or last season already: a press must not throw the episode away
  if (nextSeason === show.currentSeason) return {}

  const next = { season: nextSeason, episode: info ? firstEpisodeOf(info.seasons, nextSeason) : 1 }
  return {
    currentSeason: next.season,
    currentEpisode: next.episode,
    status: statusAfterShowProgress({
      status: show.status,
      season: show.currentSeason,
      episode: show.currentEpisode,
      nextSeason: next.season,
      nextEpisode: next.episode,
      info,
    }),
    awaitingRelease: isUnairedStart(next, info) || undefined,
    totalEpisodes: info ? lastAiredIn(info, nextSeason) : undefined,
  }
}

// Worked out from the stored show, not the one on screen, so quick presses all count
const step = async (show: Show, change: (current: Show, info: TMDBShowInfo | null) => Partial<Show>): Promise<void> => {
  const info = await loadShowInfo(show)
  await editMedia(show.id, (current) => {
    if (!isShow(current)) return null
    // Moved to other seasons while the lookup ran: this info counts in the old ones
    const sameSeasons = current.anilistIds?.join() === show.anilistIds?.join()
    const updates = change(current, sameSeasons ? info : null)
    return Object.keys(updates).length ? updates : null
  })
}

export const stepEpisode = (show: Show, delta: number): Promise<void> =>
  step(show, (current, info) => episodeStep(current, delta, info))

export const stepSeason = (show: Show, delta: number): Promise<void> =>
  step(show, (current, info) => seasonStep(current, delta, info))

/** Refreshes how many episodes are out, so the + buttons do not stop at an old count. */
export const syncEpisodeCaps = async (shows: Show[]): Promise<void> => {
  // One AniList request for the whole list: one per anime used up the rate limit the release check needs
  await prefetchAnime(shows.flatMap((show) => show.anilistIds ?? []))
  for (const show of shows) {
    const info = await loadShowInfo(show)
    if (!info) continue
    await editMedia(show.id, (current) => {
      if (!isShow(current) || current.anilistIds?.join() !== show.anilistIds?.join()) return null
      const totalEpisodes = episodeCap(current, info)
      return totalEpisodes && totalEpisodes !== current.totalEpisodes ? { totalEpisodes } : null
    })
  }
}

const minutesStep = (movie: Movie, delta: number): Partial<Movie> => {
  let nextMinutes = Math.max(0, movie.currentMinutes + delta)
  let updatedStatus: MediaStatus = movie.status

  if (movie.runtimeMinutes && movie.runtimeMinutes > 0) {
    if (nextMinutes >= movie.runtimeMinutes) {
      nextMinutes = movie.runtimeMinutes
      updatedStatus = 'completed'
    } else if (movie.status === 'next' && nextMinutes !== movie.currentMinutes) {
      updatedStatus = 'watching'
    } else if (delta < 0 && movie.status === 'completed') {
      updatedStatus = 'watching'
    }
  } else if (movie.status === 'next' && nextMinutes !== movie.currentMinutes) {
    updatedStatus = 'watching'
  }

  return { currentMinutes: nextMinutes, status: updatedStatus }
}

export const stepMinutes = async (movie: Movie, delta: number): Promise<void> => {
  await editMedia(movie.id, (current) => (isMovie(current) ? minutesStep(current, delta) : null))
}

// Next up resets progress; completed jumps to the end
export const changeStatus = async (item: TrackedMedia, newStatus: MediaStatus) => {
  if (isShow(item)) {
    const updates: Partial<Show> & { id: string } = { id: item.id, status: newStatus }

    if (newStatus === 'next') {
      updates.currentSeason = 0
      updates.currentEpisode = 0
    } else if (newStatus === 'completed') {
      let progress = null
      const info = await loadShowInfo(item)
      if (info) progress = completedProgressFromShowInfo(info)
      if (!progress) progress = savedCompletedProgress(item)
      if (progress) {
        updates.currentSeason = progress.currentSeason
        updates.currentEpisode = progress.currentEpisode
        updates.totalSeasons = progress.totalSeasons
        updates.totalEpisodes = progress.totalEpisodes
      }
    } else if (item.status === 'next') {
      if (item.currentSeason < 1) updates.currentSeason = 1
      if (item.currentEpisode < 1) updates.currentEpisode = 1
    }

    await updateMedia(updates)
    return
  }

  const updates: Partial<Movie> & { id: string } = { id: item.id, status: newStatus }

  if (newStatus === 'next') {
    updates.currentMinutes = 0
  } else if (newStatus === 'completed') {
    const progress = await resolveCompletedMovieProgress(item.tmdbId, item)
    updates.currentMinutes = progress.currentMinutes
    if (progress.runtimeMinutes) {
      updates.runtimeMinutes = progress.runtimeMinutes
    }
  }

  await updateMedia(updates)
}
