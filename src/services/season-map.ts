import { compareAiredEpisodes, type TMDBAiredEpisode } from './aired-episode'
import { firstEpisodeOf, lastEpisodeOf, type TMDBShowInfo } from './show-info'

// Moves progress between TMDB seasons and AniList seasons. Everything that changes numbering goes
// through placeEpisode, which keeps order: a later TMDB episode never lands before an earlier one.
// So "behind" and "caught up" mean the same in both numberings. test/season-map.test.ts checks that.

export interface AnimeSeason {
  anilistId: number
  malId?: number
  /** TMDB season this entry sits in, from ARM. Often wrong, so only used when episode counts agree. */
  tmdbSeason?: number
  /** AniList's planned episodes. 0 while unknown. */
  episodes: number
  started: boolean
  done: boolean
}

/** TMDB's own seasons and what has aired. */
export type TmdbAiring = Pick<TMDBShowInfo, 'seasons' | 'latestAired' | 'ended'>

export interface PlacedEpisode extends TMDBAiredEpisode {
  /** Episodes past the end of the season it was put in: 0 when it fits. */
  lost: number
  /** TMDB has more than the AniList entries can hold. */
  missing: boolean
}

/** TMDB counts a recap or two that AniList leaves out. More than that means AniList lacks episodes. */
const EXTRAS = 2

const sum = (counts: number[]): number => counts.reduce((total, n) => total + n, 0)

/** TMDB episodes from the start of one season up to the start of another. */
const tmdbEpisodesBetween = (tmdb: TmdbAiring, from: number, to: number): number =>
  sum(tmdb.seasons.filter((s) => s.seasonNumber >= from && s.seasonNumber < to).map((s) => s.episodeCount))

/** Entries known to start a TMDB season. ARM's season is taken only if the episodes before it add up. */
const findAnchors = (seasons: AnimeSeason[], tmdb: TmdbAiring): { index: number; season: number }[] => {
  const known = new Set(tmdb.seasons.map((s) => s.seasonNumber))
  const start = seasons[0]?.tmdbSeason
  const anchors = [{ index: 0, season: start && known.has(start) ? start : tmdb.seasons[0]?.seasonNumber ?? 1 }]
  seasons.forEach(({ tmdbSeason }, index) => {
    const prev = anchors[anchors.length - 1]
    if (!tmdbSeason || !known.has(tmdbSeason) || tmdbSeason <= prev.season) return
    const between = seasons.slice(prev.index, index)
    const onTmdb = tmdbEpisodesBetween(tmdb, prev.season, tmdbSeason)
    const off = Math.abs(sum(between.map((s) => s.episodes)) - onTmdb)
    if (between.some((s) => !s.episodes) || off <= Math.max(3, onTmdb * 0.2)) {
      anchors.push({ index, season: tmdbSeason })
    }
  })
  return anchors
}

/** The AniList season and episode for a TMDB one. null when it is older than the first entry. */
export const placeEpisode = (
  at: TMDBAiredEpisode,
  seasons: AnimeSeason[],
  tmdb: TmdbAiring
): PlacedEpisode | null => {
  const anchors = findAnchors(seasons, tmdb)
  const a = anchors.findLastIndex((anchor) => anchor.season <= at.season)
  if (a < 0 || !seasons.length) return null
  const end = (anchors[a + 1]?.index ?? seasons.length) - 1

  const first = firstEpisodeOf(tmdb.seasons, at.season)
  const own = at.episode >= first ? at.episode - first + 1 : at.episode
  let left = tmdbEpisodesBetween(tmdb, anchors[a].season, at.season) + own
  for (let i = anchors[a].index; ; i++) {
    const { episodes } = seasons[i]
    // A season with no planned count runs as far as TMDB has got
    if (!episodes || left <= episodes) return { season: i + 1, episode: left, lost: 0, missing: false }
    left -= episodes
    // Extras must not open a season that has not started. A whole TMDB season past this entry does.
    if (i === end || (!seasons[i + 1].started && left < own)) {
      const missing = i === seasons.length - 1 && (left >= own || left > EXTRAS)
      return { season: i + 1, episode: episodes, lost: left, missing }
    }
  }
}

/** Every aired TMDB season fits the entries. If not, the show stays on TMDB seasons. */
export const canHoldTmdb = (seasons: AnimeSeason[], tmdb: TmdbAiring): boolean => {
  const latest = tmdb.latestAired
  if (!latest) return true
  return tmdb.seasons
    .filter((s) => s.seasonNumber <= latest.season && s.episodeCount > 0)
    .every(({ seasonNumber: season }) => {
      const episode = season === latest.season ? latest.episode : lastEpisodeOf(tmdb.seasons, season)!
      const at = placeEpisode({ season, episode }, seasons, tmdb)
      return at !== null && !at.missing && at.lost <= EXTRAS
    })
}

/** The latest aired episode in AniList seasons. null when nothing aired. */
export const latestAnimeEpisode = (seasons: AnimeSeason[], tmdb: TmdbAiring): TMDBAiredEpisode | null => {
  const placed = tmdb.latestAired && placeEpisode(tmdb.latestAired, seasons, tmdb)
  const at = placed && { season: placed.season, episode: placed.episode }
  if (!tmdb.ended) return at
  // TMDB numbers no episode for some entries (Attack on Titan's Final Chapters), so an ended show counts every finished season
  const open = seasons.findIndex((s) => !s.done || !s.episodes)
  const finished = open < 0 ? seasons.length : open
  if (!finished) return at
  const end = { season: finished, episode: seasons[finished - 1].episodes }
  return !at || compareAiredEpisodes(end, at) > 0 ? end : at
}

/** TMDB progress in AniList seasons. Caught up stays caught up. null when it has no place there. */
export const toAnimeProgress = (
  at: TMDBAiredEpisode,
  seasons: AnimeSeason[],
  tmdb: TmdbAiring
): TMDBAiredEpisode | null => {
  if (tmdb.latestAired && compareAiredEpisodes(at, tmdb.latestAired) >= 0) {
    return latestAnimeEpisode(seasons, tmdb)
  }
  const placed = placeEpisode(at, seasons, tmdb)
  return placed && { season: placed.season, episode: placed.episode }
}

/** Every aired TMDB episode, in order. */
const airedEpisodes = (tmdb: TmdbAiring): TMDBAiredEpisode[] => {
  const latest = tmdb.latestAired
  if (!latest) return []
  return tmdb.seasons
    .filter((s) => s.seasonNumber <= latest.season)
    .flatMap(({ seasonNumber: season }) => {
      const first = firstEpisodeOf(tmdb.seasons, season)
      const last = season === latest.season ? latest.episode : lastEpisodeOf(tmdb.seasons, season) ?? 0
      return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => ({ season, episode: first + i }))
    })
}

/** AniList progress in TMDB seasons: the last TMDB episode that is not past it. Episodes AniList lacks are unseen. */
export const toTmdbProgress = (
  at: TMDBAiredEpisode,
  seasons: AnimeSeason[],
  tmdb: TmdbAiring
): TMDBAiredEpisode | null => {
  const aired = airedEpisodes(tmdb)
  const seen = aired.findLast((ep) => {
    const placed = placeEpisode(ep, seasons, tmdb)
    return !placed || (!placed.missing && compareAiredEpisodes(placed, at) <= 0)
  })
  return seen ?? aired[0] ?? null
}

/** Progress no AniList season has: an episode past its end, or a season that has not started. */
export const isMisplaced = (at: TMDBAiredEpisode, seasons: AnimeSeason[]): boolean => {
  if (at.season < 1) return false
  const season = seasons[at.season - 1]
  if (!season) return true
  // Episode 1 of an announced season is where the season button goes
  if (!season.started) return at.episode > 1
  return season.episodes > 0 && at.episode > season.episodes
}

/** How v2.4.4 and older turned TMDB progress into AniList progress, trusting ARM's season. */
const placeBefore245 = (at: TMDBAiredEpisode, seasons: AnimeSeason[]): TMDBAiredEpisode => {
  const group = seasons.map((s, i) => ({ s, i })).filter(({ s }) => s.tmdbSeason === at.season)
  let left = at.episode
  for (const [n, { s, i }] of group.entries()) {
    if (left <= s.episodes || n === group.length - 1) return { season: i + 1, episode: left }
    left -= s.episodes
  }
  return at
}

/** The TMDB episode an older version turned into this progress. null when there is none. */
export const beforeMisplaced = (
  at: TMDBAiredEpisode,
  seasons: AnimeSeason[],
  tmdb: TmdbAiring
): TMDBAiredEpisode | null =>
  airedEpisodes(tmdb).findLast((ep) => compareAiredEpisodes(placeBefore245(ep, seasons), at) === 0) ?? null
