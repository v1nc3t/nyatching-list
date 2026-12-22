import { MediaStatus, Movie, Show, TrackedMedia, isShow } from '../types'
import { updateMedia } from '../storage'
import {
  getTMDBShowInfo,
  statusAfterShowProgress,
  getAiredEpisodeCountForSeason,
  completedProgressFromShowInfo,
  resolveCompletedShowProgress,
  resolveCompletedMovieProgress,
  TMDBShowInfo,
} from './tmdb'
import { getAnimeShowInfo } from './anime'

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

export const stepEpisode = async (show: Show, delta: number) => {
  const floor = show.status === 'next' ? 0 : 1
  let nextEpisode = Math.max(floor, show.currentEpisode + delta)
  if (show.totalEpisodes && show.totalEpisodes > 0) {
    nextEpisode = Math.min(nextEpisode, show.totalEpisodes)
  }

  const info = await loadShowInfo(show)
  // No answer from TMDB or AniList: at the last known episode, wait. If more is out, the release
  // check moves it back to watching; completed would never be checked again.
  const waitOffline =
    !info &&
    show.tmdbId &&
    show.status !== 'dropped' &&
    nextEpisode !== show.currentEpisode &&
    nextEpisode === show.totalEpisodes
  const updatedStatus = waitOffline ? 'waiting' : statusAfterShowProgress({
    status: show.status,
    season: show.currentSeason,
    episode: show.currentEpisode,
    nextSeason: show.currentSeason,
    nextEpisode,
    info,
  })

  const updates: Partial<Show> & { id: string } = {
    id: show.id,
    currentEpisode: nextEpisode,
    status: updatedStatus,
  }
  if (updatedStatus === 'watching' && show.currentSeason < 1 && nextEpisode > 0) updates.currentSeason = 1

  await updateMedia(updates)
}

export const stepMinutes = async (movie: Movie, delta: number) => {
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

  await updateMedia({ id: movie.id, currentMinutes: nextMinutes, status: updatedStatus })
}

// A season step starts the new season at episode 1
export const stepSeason = async (show: Show, delta: number) => {
  const floor = show.status === 'next' ? 0 : 1
  let nextSeason = Math.max(floor, show.currentSeason + delta)

  if (show.totalSeasons && show.totalSeasons > 0) {
    nextSeason = Math.min(nextSeason, show.totalSeasons)
  }

  const info = await loadShowInfo(show)
  const updates: Partial<Show> & { id: string } = {
    id: show.id,
    currentSeason: nextSeason,
    currentEpisode: 1,
    status: statusAfterShowProgress({
      status: show.status,
      season: show.currentSeason,
      episode: show.currentEpisode,
      nextSeason,
      nextEpisode: 1,
      info,
    }),
  }

  if (info) {
    const airedCount = getAiredEpisodeCountForSeason(info, nextSeason)
    updates.totalEpisodes = airedCount || undefined
  }

  await updateMedia(updates)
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
      if (!progress) {
        progress = await resolveCompletedShowProgress(undefined, item)
      }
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
