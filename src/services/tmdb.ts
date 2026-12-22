import type { TMDBAiredEpisode, TMDBEpisodeRef } from './aired-episode'
import {
  airedEpisodeCountForSeason,
  compareAiredEpisodes,
  getLatestAiredEpisode,
  getLatestAiredFromEpisodeList,
} from './aired-episode'
import type { MediaStatus } from '../types'

export type { TMDBEpisodeRef, TMDBAiredEpisode } from './aired-episode'
export {
  getLatestAiredEpisode,
  compareAiredEpisodes,
  isAiredAheadOfProgress,
  airedEpisodeCountForSeason,
} from './aired-episode'

const TMDB_READ_TOKEN = import.meta.env.VITE_TMDB_READ_TOKEN
const TMDB_BASE_URL = 'https://api.themoviedb.org/3'
export const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p/w185'

export interface TMDBSuggestion {
  id: number
  mediaType: 'show' | 'movie'
  title: string
  year?: number
  posterPath?: string
}

export interface TMDBSeasonInfo {
  seasonNumber: number
  episodeCount: number
}

export interface TMDBShowInfo {
  totalSeasons: number
  seasons: TMDBSeasonInfo[]
  lastSeason: TMDBSeasonInfo
  latestAired: TMDBAiredEpisode | null
  /** TMDB Ended or Canceled. False when the status is missing. */
  ended: boolean
}

export interface TMDBExternalFindResult {
  title: string
  mediaType: 'show' | 'movie'
  tmdbId: number
  posterPath?: string
  totalSeasons?: number
  runtimeMinutes?: number
  releaseYear?: number
  showInfo?: TMDBShowInfo
}

export interface TMDBTvDetails {
  number_of_seasons?: number
  seasons?: { season_number?: number; episode_count?: number }[]
  last_episode_to_air?: TMDBEpisodeRef | null
  next_episode_to_air?: TMDBEpisodeRef | null
  status?: string
}

export interface TMDBMovieDetails {
  runtime?: number
}

export type CompletedShowProgress = {
  currentSeason: number
  currentEpisode: number
  totalSeasons: number
  totalEpisodes: number
}

const defaultHeaders = {
  Authorization: `Bearer ${TMDB_READ_TOKEN}`,
  'Content-Type': 'application/json'
}

/**
 * Live multi-search for title auto-complete in manual add
 */
export const searchTMDB = async (query: string): Promise<TMDBSuggestion[]> => {
  if (!query.trim() || query.length < 2) return []

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(query)}&include_adult=false`,
      { headers: defaultHeaders }
    )

    if (!res.ok) return []

    const data = await res.json()

    return data.results
      .filter((item: any) => item.media_type === 'movie' || item.media_type === 'tv')
      .slice(0, 5)
      .map((item: any) => {
        const isShow = item.media_type === 'tv'
        const dateStr = isShow ? item.first_air_date : item.release_date
        return {
          id: item.id,
          mediaType: isShow ? 'show' : 'movie',
          title: isShow ? item.name : item.title,
          year: dateStr ? new Date(dateStr).getFullYear() : undefined,
          posterPath: item.poster_path ? `${TMDB_IMAGE_BASE_URL}${item.poster_path}` : undefined
        }
      })
  } catch (err) {
    console.error('TMDB Search Error:', err)
    return []
  }
}

/**
 * Fetch detailed show/movie details (seasons or runtime)
 */
export async function getTMDBDetails(id: number, mediaType: 'show'): Promise<TMDBTvDetails | null>
export async function getTMDBDetails(id: number, mediaType: 'movie'): Promise<TMDBMovieDetails | null>
export async function getTMDBDetails(
  id: number,
  mediaType: 'show' | 'movie'
): Promise<TMDBTvDetails | TMDBMovieDetails | null> {
  const endpoint = mediaType === 'show' ? `/tv/${id}` : `/movie/${id}`
  // TMDB lets browsers keep an answer for hours; no-cache asks if it changed, so new episodes show up
  const res = await fetch(`${TMDB_BASE_URL}${endpoint}`, {
    headers: defaultHeaders,
    cache: 'no-cache',
  })

  if (!res.ok) return null
  return res.json()
}

export const getTMDBSeasonEpisodes = async (
  tvId: number,
  seasonNumber: number
): Promise<TMDBEpisodeRef[] | null> => {
  const res = await fetch(`${TMDB_BASE_URL}/tv/${tvId}/season/${seasonNumber}`, {
    headers: defaultHeaders,
    cache: 'no-cache',
  })

  if (!res.ok) return null

  const data = await res.json()
  const episodes = Array.isArray(data.episodes) ? data.episodes : []

  return episodes.map((ep: { air_date?: string; episode_number?: number; season_number?: number }) => ({
    air_date: ep.air_date,
    episode_number: ep.episode_number,
    season_number: typeof ep.season_number === 'number' ? ep.season_number : seasonNumber,
  }))
}

/** Latest aired episode. Also reads that season's episode list, which TMDB updates before last_episode_to_air. */
export const getTMDBLatestAired = async (
  tvId: number,
  details: TMDBTvDetails | null,
  fallbackSeason: number
): Promise<TMDBAiredEpisode | null> => {
  const latest = getLatestAiredEpisode(details)
  const seasonNumber = latest?.season ?? fallbackSeason
  if (!seasonNumber) return latest

  const episodes = await getTMDBSeasonEpisodes(tvId, seasonNumber)
  if (!episodes) return latest
  const fromSeason = getLatestAiredFromEpisodeList(episodes)
  if (fromSeason && (!latest || compareAiredEpisodes(fromSeason, latest) > 0)) {
    return fromSeason
  }
  return latest
}

export const parseTMDBShowInfo = (details: TMDBTvDetails | null): TMDBShowInfo | null => {
  if (!details) return null

  const seasons: TMDBSeasonInfo[] = (details.seasons ?? [])
    .filter((s): s is { season_number: number; episode_count?: number } =>
      typeof s.season_number === 'number' && s.season_number > 0
    )
    .map((s) => ({
      seasonNumber: s.season_number,
      episodeCount: typeof s.episode_count === 'number' ? s.episode_count : 0,
    }))
    .sort((a, b) => a.seasonNumber - b.seasonNumber)

  const withEpisodes = seasons.filter((s) => s.episodeCount > 0)
  const lastSeason = (withEpisodes.length > 0 ? withEpisodes : seasons).at(-1)
  const totalSeasons =
    typeof details.number_of_seasons === 'number' && details.number_of_seasons > 0
      ? details.number_of_seasons
      : lastSeason?.seasonNumber

  if (!totalSeasons) return null

  const latestAired = getLatestAiredEpisode(details)
  const next = details.next_episode_to_air
  // An episode still to air means more is coming, even when TMDB already says Ended
  const moreToAir = Boolean(
    next &&
      (next.season_number ?? 0) > 0 &&
      !(latestAired?.season === next.season_number && latestAired?.episode === next.episode_number)
  )

  return {
    totalSeasons,
    seasons,
    lastSeason: lastSeason
      ? { ...lastSeason, episodeCount: Math.max(1, lastSeason.episodeCount) }
      : { seasonNumber: totalSeasons, episodeCount: 1 },
    latestAired,
    ended: (details.status === 'Ended' || details.status === 'Canceled') && !moreToAir,
  }
}

/** Status after a season or episode step. Caught up on an unfinished show waits. */
export const statusAfterShowProgress = (input: {
  status: MediaStatus
  season: number
  episode: number
  nextSeason: number
  nextEpisode: number
  info: TMDBShowInfo | null
}): MediaStatus => {
  const { status, season, episode, nextSeason, nextEpisode, info } = input
  if (status === 'dropped') return status

  const latest = info?.latestAired
  const atLastAired = Boolean(latest && latest.season === nextSeason && nextEpisode >= latest.episode)
  if (atLastAired && info && latest) {
    const seasonsToCome = info.totalSeasons > latest.season
    if (!info.ended || seasonsToCome) return 'waiting'
    return 'completed'
  }

  const moved = nextSeason !== season || nextEpisode !== episode
  if (moved && (status === 'waiting' || status === 'completed' || status === 'next')) return 'watching'
  return status
}

export const getTMDBShowInfo = async (id: number): Promise<TMDBShowInfo | null> => {
  const details = await getTMDBDetails(id, 'show')
  const info = parseTMDBShowInfo(details)
  // Same source as the release check, so both agree on the last episode
  return info && { ...info, latestAired: await getTMDBLatestAired(id, details, 1) }
}

export const getEpisodeCountForSeason = (
  info: TMDBShowInfo,
  seasonNumber: number
): number | undefined => {
  return info.seasons.find((s) => s.seasonNumber === seasonNumber)?.episodeCount
}

export const getAiredEpisodeCountForSeason = (
  info: TMDBShowInfo,
  seasonNumber: number
): number | undefined => {
  return airedEpisodeCountForSeason(
    info.latestAired,
    seasonNumber,
    getEpisodeCountForSeason(info, seasonNumber)
  )
}

export const completedProgressFromShowInfo = (info: TMDBShowInfo): CompletedShowProgress => {
  if (info.latestAired) {
    const aired =
      getAiredEpisodeCountForSeason(info, info.latestAired.season) ?? info.latestAired.episode
    return {
      currentSeason: info.latestAired.season,
      currentEpisode: info.latestAired.episode,
      totalSeasons: info.totalSeasons,
      totalEpisodes: aired,
    }
  }

  return {
    currentSeason: info.lastSeason.seasonNumber,
    currentEpisode: info.lastSeason.episodeCount,
    totalSeasons: info.totalSeasons,
    totalEpisodes: info.lastSeason.episodeCount,
  }
}

export const resolveCompletedShowProgress = async (
  tmdbId: number | undefined,
  fallback: {
    totalSeasons?: number
    totalEpisodes?: number
    currentSeason: number
    currentEpisode: number
  }
): Promise<CompletedShowProgress | null> => {
  if (tmdbId) {
    const info = await getTMDBShowInfo(tmdbId)
    if (info) return completedProgressFromShowInfo(info)
  }

  const season = fallback.totalSeasons && fallback.totalSeasons > 0
    ? fallback.totalSeasons
    : fallback.currentSeason
  const episode = fallback.totalEpisodes && fallback.totalEpisodes > 0
    ? fallback.totalEpisodes
    : fallback.currentEpisode

  if (!season) return null

  return {
    currentSeason: season,
    currentEpisode: episode || 1,
    totalSeasons: fallback.totalSeasons ?? season,
    totalEpisodes: fallback.totalEpisodes ?? episode ?? 1,
  }
}

export const resolveCompletedMovieProgress = async (
  tmdbId: number | undefined,
  fallback: { runtimeMinutes?: number; currentMinutes: number }
): Promise<{ currentMinutes: number; runtimeMinutes?: number }> => {
  let runtime = fallback.runtimeMinutes

  if ((!runtime || runtime <= 0) && tmdbId) {
    const details = await getTMDBDetails(tmdbId, 'movie')
    if (details?.runtime && details.runtime > 0) {
      runtime = details.runtime
    }
  }

  return {
    currentMinutes: runtime && runtime > 0 ? runtime : fallback.currentMinutes,
    runtimeMinutes: runtime,
  }
}

/**
 * Looks up TMDB metadata directly using an IMDb ID (e.g. tt0903747)
 */
export const fetchTmdbByImdbId = async (
  imdbId: string
): Promise<TMDBExternalFindResult | null> => {
  if (!imdbId.trim()) return null

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/find/${imdbId}?external_source=imdb_id`,
      { headers: defaultHeaders }
    )

    if (!res.ok) return null

    const data = await res.json()

    // 1. Check TV Show matches
    if (data.tv_results && data.tv_results.length > 0) {
      const show = data.tv_results[0]
      const details = await getTMDBDetails(show.id, 'show')
      const showInfo = parseTMDBShowInfo(details)

      return {
        title: show.name || show.original_name,
        mediaType: 'show',
        tmdbId: show.id,
        posterPath: show.poster_path
          ? `${TMDB_IMAGE_BASE_URL}${show.poster_path}`
          : undefined,
        totalSeasons: showInfo?.totalSeasons ?? details?.number_of_seasons,
        releaseYear: show.first_air_date
          ? new Date(show.first_air_date).getFullYear()
          : undefined,
        showInfo: showInfo ?? undefined,
      }
    }

    // 2. Check Movie matches
    if (data.movie_results && data.movie_results.length > 0) {
      const movie = data.movie_results[0]
      const details = await getTMDBDetails(movie.id, 'movie')

      return {
        title: movie.title || movie.original_title,
        mediaType: 'movie',
        tmdbId: movie.id,
        posterPath: movie.poster_path
          ? `${TMDB_IMAGE_BASE_URL}${movie.poster_path}`
          : undefined,
        runtimeMinutes: details?.runtime,
        releaseYear: movie.release_date
          ? new Date(movie.release_date).getFullYear()
          : undefined
      }
    }

    return null
  } catch (err) {
    console.error('TMDB External Find Error:', err)
    return null
  }
}

const selfCheckShowProgressStatus = (): void => {
  const ongoing: TMDBShowInfo = {
    totalSeasons: 3,
    seasons: [],
    lastSeason: { seasonNumber: 2, episodeCount: 8 },
    latestAired: { season: 2, episode: 8 },
    ended: false,
  }
  const endedShow: TMDBShowInfo = { ...ongoing, totalSeasons: 2, ended: true }
  const step = (over: Partial<Parameters<typeof statusAfterShowProgress>[0]> = {}) =>
    statusAfterShowProgress({
      status: 'watching',
      season: 2,
      episode: 7,
      nextSeason: 2,
      nextEpisode: 8,
      info: ongoing,
      ...over,
    })

  if (step({ status: 'waiting', season: 2, episode: 8, nextEpisode: 7 }) !== 'watching') {
    throw new Error('backing up a waiting show returns to watching')
  }
  if (step({ status: 'waiting', season: 2, episode: 8, nextEpisode: 7, info: null }) !== 'watching') {
    throw new Error('backing up a waiting show returns to watching without tmdb')
  }
  if (step() !== 'waiting') throw new Error('last aired episode of an ongoing show waits')
  if (step({ info: endedShow }) !== 'completed') throw new Error('last aired episode of an ended show completes')
  if (step({ nextEpisode: 9 }) !== 'waiting') throw new Error('past the last known episode waits')
  if (step({ info: { ...endedShow, totalSeasons: 3 } }) !== 'waiting') {
    throw new Error('later seasons stay waiting')
  }
  if (step({ status: 'completed', season: 2, episode: 8, nextEpisode: 7, info: endedShow }) !== 'watching') {
    throw new Error('backing up a completed show returns to watching')
  }
  if (step({ status: 'next', episode: 0, nextEpisode: 1, info: null }) !== 'watching') {
    throw new Error('leaving next up starts watching')
  }
  if (step({ status: 'dropped', season: 2, episode: 8, nextEpisode: 7 }) !== 'dropped') {
    throw new Error('dropped stays dropped')
  }
  if (step({ nextEpisode: 7 }) !== 'watching') throw new Error('mid-season progress stays watching')
  if (step({ status: 'waiting', season: 1, episode: 8, nextSeason: 2, nextEpisode: 1 }) !== 'watching') {
    throw new Error('starting a later season leaves waiting')
  }

  const parsed = parseTMDBShowInfo({
    status: 'Returning Series',
    number_of_seasons: 3,
    seasons: [{ season_number: 2, episode_count: 8 }],
    last_episode_to_air: { season_number: 2, episode_number: 8 },
  })
  if (!parsed || parsed.ended || parsed.latestAired?.episode !== 8) {
    throw new Error('returning series is not ended')
  }
  const endedParsed = parseTMDBShowInfo({
    status: 'Ended',
    number_of_seasons: 2,
    seasons: [{ season_number: 2, episode_count: 8 }],
    last_episode_to_air: { season_number: 2, episode_number: 8 },
  })
  if (!endedParsed?.ended) throw new Error('ended series is ended')
  const stillAiring = parseTMDBShowInfo({
    status: 'Ended',
    number_of_seasons: 2,
    last_episode_to_air: { season_number: 2, episode_number: 8 },
    next_episode_to_air: { season_number: 2, episode_number: 9, air_date: '2999-01-01' },
  })
  if (stillAiring?.ended) throw new Error('a scheduled episode means not ended')
}

selfCheckShowProgressStatus()