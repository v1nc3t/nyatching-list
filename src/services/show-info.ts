import { compareAiredEpisodes, type TMDBAiredEpisode } from './aired-episode'
import type { MediaStatus } from '../types'

// What a show has aired and what that means for its status. No network, so all of it can be tested.

export interface TMDBSeasonInfo {
  seasonNumber: number
  episodeCount: number
  /** Set when TMDB numbers episodes across seasons: One Piece season 22 starts at 1089. */
  firstEpisode?: number
}

export interface TMDBShowInfo {
  totalSeasons: number
  seasons: TMDBSeasonInfo[]
  lastSeason: TMDBSeasonInfo
  latestAired: TMDBAiredEpisode | null
  /** TMDB Ended or Canceled. False when the status is missing. */
  ended: boolean
}

export const firstEpisodeOf = (seasons: TMDBSeasonInfo[], season: number): number =>
  seasons.find((s) => s.seasonNumber === season)?.firstEpisode ?? 1

/** Number of a season's last episode. undefined while the season is unknown or empty. */
export const lastEpisodeOf = (seasons: TMDBSeasonInfo[], season: number): number | undefined => {
  const found = seasons.find((s) => s.seasonNumber === season)
  return found?.episodeCount ? (found.firstEpisode ?? 1) - 1 + found.episodeCount : undefined
}

/** Highest episode number out in a season. undefined when none is, or it is unknown. */
export const lastAiredIn = (info: TMDBShowInfo, season: number): number | undefined => {
  const latest = info.latestAired
  if (!latest || latest.season < season) return undefined
  return latest.season === season ? latest.episode : lastEpisodeOf(info.seasons, season)
}

/** The first episode of a season with nothing out yet, so it cannot have been watched. */
export const isUnairedStart = (at: TMDBAiredEpisode, info: TMDBShowInfo | null): boolean =>
  Boolean(info) &&
  at.season >= 1 &&
  at.episode === firstEpisodeOf(info!.seasons, at.season) &&
  (!info!.latestAired || info!.latestAired.season < at.season)

/** The episode after this one, in the next season once this season is over. */
export const episodeAfter = (at: TMDBAiredEpisode, info: TMDBShowInfo): TMDBAiredEpisode => {
  const last = lastEpisodeOf(info.seasons, at.season)
  // The count only ends a season once a later one airs: TMDB can list too few episodes
  if (info.latestAired && info.latestAired.season > at.season && last && at.episode >= last) {
    const next = info.seasons.find((s) => s.seasonNumber > at.season && s.episodeCount > 0)
    const season = next?.seasonNumber ?? at.season + 1
    return { season, episode: firstEpisodeOf(info.seasons, season) }
  }
  return { season: at.season, episode: at.episode + 1 }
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

  const next = { season: nextSeason, episode: nextEpisode }
  const latest = info?.latestAired
  if (info && latest && compareAiredEpisodes(next, latest) >= 0) {
    return info.ended && info.totalSeasons <= latest.season ? 'completed' : 'waiting'
  }
  if (isUnairedStart(next, info) && !info?.ended) return 'waiting'

  const moved = nextSeason !== season || nextEpisode !== episode
  if (moved && (status === 'waiting' || status === 'completed' || status === 'next')) return 'watching'
  return status
}
