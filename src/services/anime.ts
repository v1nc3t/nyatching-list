import {
  compareAiredEpisodes,
  getAiredEpisodeCountForSeason,
  getTMDBDetails,
  getTMDBLatestAired,
  parseTMDBShowInfo,
  type TMDBAiredEpisode,
  type TMDBShowInfo,
} from './tmdb'
import { getAllMedia, getMediaById, saveMedia } from '../storage'
import { Show, isShow } from '../types'

// TMDB lumps anime cours into long seasons. AniList keeps each cour or sequel as its own
// entry, so an anime's seasons are its TV/ONA entries in air order.
// What has aired and whether the show ended still come from TMDB, moved onto those seasons:
// AniList's airing data missed new episodes and called shows finished that TMDB still runs.
// ARM maps a TMDB id to those entries: https://arm.haglund.dev
// Both send CORS headers, so no host_permissions: adding some would disable the extension on update until approved.

const ARM_URL = 'https://arm.haglund.dev/api/v2/themoviedb'
const ARM_IDS_URL = 'https://arm.haglund.dev/api/v2/ids'
const ANILIST_URL = 'https://graphql.anilist.co'
const SEASON_FORMATS = ['TV', 'TV_SHORT', 'ONA']
const DONE_STATUSES = ['FINISHED', 'CANCELLED']

interface ArmEntry {
  anilist?: number | null
  myanimelist?: number | null
  'themoviedb-season'?: number | null
}

interface AniListMedia {
  id: number
  idMal?: number | null
  format?: string | null
  status?: string | null
  episodes?: number | null
  startDate?: { year?: number | null; month?: number | null; day?: number | null }
  relations?: { edges: { relationType: string; node: AniListMedia }[] }
}

export interface AnimeSeason {
  anilistId: number
  malId?: number
  /** TMDB season this entry sits in, from ARM. Places TMDB episodes and converts old progress. */
  tmdbSeason?: number
  /** AniList's planned episodes. 0 while unknown. */
  episodes: number
  started: boolean
  done: boolean
}

export interface AnimeLink {
  anilistIds: number[]
  malId?: number
  seasons: AnimeSeason[]
  info: TMDBShowInfo
}

/** The TMDB parts an anime uses: its own season numbers, never shown. */
type TmdbAiring = Pick<TMDBShowInfo, 'seasons' | 'latestAired' | 'ended'>

const FIELDS = 'id idMal format status episodes startDate { year month day }'
const QUERY = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) {
  ${FIELDS} relations { edges { relationType node { ${FIELDS} } } } } } }`
const PAGE_SIZE = 50
const ARM_BATCH = 100

const fetchAniList = async (ids: number[]): Promise<AniListMedia[] | null> => {
  try {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { ids } }),
    })
    if (!res.ok) return null
    const data = await res.json()
    const media = data?.data?.Page?.media
    return Array.isArray(media) ? media : null
  } catch (err) {
    console.error('AniList Error:', err)
    return null
  }
}

// AniList allows 30 requests a minute while degraded (90 otherwise). One request per anime ran
// out of that with a bigger list, and the anime over the limit got no release check that day.
// So a whole list is fetched 50 entries per request and kept for a few minutes.
const CACHE_MS = 5 * 60 * 1000
const mediaCache = new Map<number, { media: AniListMedia; at: number }>()
/** TMDB season ARM gives each AniList entry; null when it has none. */
const tmdbSeasonCache = new Map<number, { season: number | null; at: number }>()

/** TMDB seasons for AniList entries, 100 per request. Answers come back in the order asked. */
const fetchArmSeasons = async (ids: number[]): Promise<void> => {
  try {
    const res = await fetch(ARM_IDS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ids.map((anilist) => ({ anilist }))),
    })
    if (!res.ok) return
    const data = await res.json()
    if (!Array.isArray(data)) return
    const now = Date.now()
    ids.forEach((id, i) => {
      const season = (data[i] as ArmEntry | null)?.['themoviedb-season']
      tmdbSeasonCache.set(id, { season: season && season > 0 ? season : null, at: now })
    })
  } catch (err) {
    console.error('ARM Error:', err)
  }
}

/** Loads AniList entries and their TMDB seasons into the cache. false when an AniList request failed. */
export const prefetchAnime = async (ids: number[]): Promise<boolean> => {
  const now = Date.now()
  const stale = (cache: Map<number, { at: number }>) =>
    [...new Set(ids)].filter((id) => (cache.get(id)?.at ?? 0) <= now - CACHE_MS)
  // ARM failing only loses the season anchors: TMDB episodes are then counted across seasons
  const arm = stale(tmdbSeasonCache)
  for (let i = 0; i < arm.length; i += ARM_BATCH) await fetchArmSeasons(arm.slice(i, i + ARM_BATCH))
  const missing = stale(mediaCache)
  for (let i = 0; i < missing.length; i += PAGE_SIZE) {
    const media = await fetchAniList(missing.slice(i, i + PAGE_SIZE))
    if (!media) return false
    for (const m of media) mediaCache.set(m.id, { media: m, at: now })
  }
  return true
}

/** ARM entries for a TMDB show. [] means not an anime, null means the lookup failed. */
const fetchArm = async (tmdbId: number): Promise<ArmEntry[] | null> => {
  try {
    const res = await fetch(`${ARM_URL}?id=${tmdbId}`)
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data) ? data : null
  } catch (err) {
    console.error('ARM Error:', err)
    return null
  }
}

/** TMDB's aired episodes and status. null when TMDB did not answer. */
const fetchTmdbAiring = async (tmdbId: number): Promise<TmdbAiring | null> => {
  try {
    const details = await getTMDBDetails(tmdbId, 'show')
    if (!details) return null
    const info = parseTMDBShowInfo(details)
    return {
      seasons: info?.seasons ?? [],
      latestAired: await getTMDBLatestAired(tmdbId, details, 1),
      ended: info?.ended ?? false,
    }
  } catch (err) {
    console.error('TMDB Error:', err)
    return null
  }
}

const startKey = (m: AniListMedia): number => {
  const d = m.startDate
  // Unknown start dates (announced seasons) go last
  if (!d?.year) return Number.MAX_SAFE_INTEGER
  return d.year * 10000 + (d.month ?? 12) * 100 + (d.day ?? 31)
}

const isSeason = (m: AniListMedia): boolean => SEASON_FORMATS.includes(m.format ?? '')

/** Appends the sequel of the last season when AniList has it but the list lacks it. */
const withSequel = (list: AniListMedia[]): AniListMedia[] => {
  const sequel = list.at(-1)?.relations?.edges.find(
    (e) => e.relationType === 'SEQUEL' && isSeason(e.node) && !list.some((m) => m.id === e.node.id)
  )
  return sequel ? [...list, sequel.node] : list
}

const orderSeasons = (media: AniListMedia[], keep = isSeason): AniListMedia[] =>
  withSequel(media.filter(keep).sort((a, b) => startKey(a) - startKey(b)))

const toSeason = (m: AniListMedia, tmdbSeason?: number): AnimeSeason => ({
  anilistId: m.id,
  malId: m.idMal ?? undefined,
  tmdbSeason,
  episodes: m.episodes ?? 0,
  started: m.status !== 'NOT_YET_RELEASED',
  done: DONE_STATUSES.includes(m.status ?? ''),
})

/** TMDB's latest aired episode as an anime season and episode. null when nothing aired. */
const toAnimeEpisode = (seasons: AnimeSeason[], tmdb: TmdbAiring): TMDBAiredEpisode | null => {
  // TMDB's recaps and extras must not land in a season AniList has not started
  const last = seasons.findLastIndex((s) => s.started)
  const latest = tmdb.latestAired
  let at: TMDBAiredEpisode | null = null
  if (latest && last >= 0) {
    // ARM says which entry a TMDB season starts at. Without it, count episodes across TMDB seasons.
    const anchor = seasons.findIndex((s, i) => s.tmdbSeason === latest.season && i <= last)
    let left =
      anchor >= 0
        ? latest.episode
        : tmdb.seasons.reduce((n, s) => (s.seasonNumber < latest.season ? n + s.episodeCount : n), 0) + latest.episode
    for (let i = Math.max(anchor, 0); i <= last; i++) {
      const { episodes } = seasons[i]
      // The next entry starts a TMDB season of its own, so this TMDB season's extra episodes stay here
      const nextSeason = seasons[i + 1]?.tmdbSeason ?? 0
      const ownSeason = nextSeason > latest.season && tmdb.seasons.some((s) => s.seasonNumber === nextSeason)
      // A season with no planned count runs as far as TMDB has got
      if (!episodes || left <= episodes || i === last || ownSeason) {
        at = { season: i + 1, episode: episodes ? Math.min(left, episodes) : left }
        break
      }
      left -= episodes
    }
  }
  if (!tmdb.ended) return at
  // TMDB numbers no episode for some entries (Attack on Titan's Final Chapters), so an ended show counts every finished season
  const open = seasons.findIndex((s) => !s.done || !s.episodes)
  const finished = open < 0 ? seasons.length : open
  if (!finished) return at
  const end = { season: finished, episode: seasons[finished - 1].episodes }
  return !at || compareAiredEpisodes(end, at) > 0 ? end : at
}

/** Same shape as the TMDB info, so progress and release checks work unchanged. */
export const seasonsToShowInfo = (
  seasons: AnimeSeason[],
  latestAired: TMDBAiredEpisode | null,
  ended: boolean
): TMDBShowInfo | null => {
  if (!seasons.length) return null
  const list = seasons.map((s, i) => ({
    seasonNumber: i + 1,
    // Unknown count: the episodes aired so far
    episodeCount: s.episodes || (latestAired?.season === i + 1 ? latestAired.episode : 0),
  }))
  const withEpisodes = list.filter((s) => s.episodeCount > 0)
  const lastSeason = (withEpisodes.length ? withEpisodes : list).at(-1)!
  return {
    totalSeasons: seasons.length,
    seasons: list,
    lastSeason: { ...lastSeason, episodeCount: Math.max(1, lastSeason.episodeCount) },
    latestAired,
    ended,
  }
}

const toLink = (
  ordered: AniListMedia[],
  tmdb: TmdbAiring,
  tmdbSeasons = new Map<number, number>()
): AnimeLink | null => {
  const seasons = ordered.map((m) => toSeason(m, tmdbSeasons.get(m.id)))
  const info = seasonsToShowInfo(seasons, toAnimeEpisode(seasons, tmdb), tmdb.ended && seasons.every((s) => s.done))
  if (!info) return null
  return { anilistIds: seasons.map((s) => s.anilistId), malId: seasons[0].malId, seasons, info }
}

/** Anime seasons for a TMDB show. null: not an anime. undefined: lookup failed, try later. */
export const findAnimeByTmdbId = async (tmdbId: number): Promise<AnimeLink | null | undefined> => {
  const arm = await fetchArm(tmdbId)
  if (!arm) return undefined
  const tmdbSeasons = new Map<number, number>()
  for (const e of arm) {
    const season = e['themoviedb-season']
    if (e.anilist && season && season > 0) tmdbSeasons.set(e.anilist, season)
  }
  if (!tmdbSeasons.size) return null
  const [media, tmdb] = await Promise.all([fetchAniList([...tmdbSeasons.keys()]), fetchTmdbAiring(tmdbId)])
  if (!media || !tmdb) return undefined
  // A special TMDB counts inside a season (e.g. Attack on Titan Final Chapters) is a season too
  const keep = (m: AniListMedia) => isSeason(m) || (tmdbSeasons.has(m.id) && m.format !== 'MOVIE')
  return toLink(orderSeasons(media, keep), tmdb, tmdbSeasons)
}

/** Live info for a linked anime. anilistIds grows when a new sequel shows up. */
export const getAnimeShowInfo = async (anilistIds: number[], tmdbId: number): Promise<AnimeLink | null> => {
  const [loaded, tmdb] = await Promise.all([prefetchAnime(anilistIds), fetchTmdbAiring(tmdbId)])
  if (!loaded || !tmdb) return null
  // Keep the stored order so saved progress never shifts; only append new sequels
  const stored = anilistIds.map((id) => mediaCache.get(id)?.media)
  // A missing entry would shift every later season number, so give no info instead
  if (stored.some((m) => !m)) return null
  const tmdbSeasons = new Map<number, number>()
  for (const id of anilistIds) {
    const season = tmdbSeasonCache.get(id)?.season
    if (season) tmdbSeasons.set(id, season)
  }
  return toLink(withSequel(stored as AniListMedia[]), tmdb, tmdbSeasons)
}

/** TMDB season/episode to the anime season holding the same episode. null when it does not map. */
export const convertTmdbProgress = (
  season: number,
  episode: number,
  seasons: AnimeSeason[]
): { season: number; episode: number } | null => {
  if (season < 1 || episode < 1) return null
  const group = seasons.map((s, i) => ({ s, i })).filter(({ s }) => s.tmdbSeason === season)
  let left = episode
  for (const [n, { s, i }] of group.entries()) {
    if (left <= s.episodes || n === group.length - 1) return { season: i + 1, episode: left }
    left -= s.episodes
  }
  return null
}

const linkUpdates = (show: Show, link: AnimeLink): Partial<Show> => {
  const at = convertTmdbProgress(show.currentSeason, show.currentEpisode, link.seasons)
  const season = at?.season ?? show.currentSeason
  const episode = at?.episode ?? show.currentEpisode
  const told =
    show.lastNotifiedSeason && show.lastNotifiedEpisode
      ? convertTmdbProgress(show.lastNotifiedSeason, show.lastNotifiedEpisode, link.seasons)
      : null
  const aired = getAiredEpisodeCountForSeason(link.info, season)
  return {
    anilistIds: link.anilistIds,
    malId: link.malId,
    currentSeason: season,
    currentEpisode: episode,
    totalSeasons: link.info.totalSeasons,
    totalEpisodes: aired ? Math.max(aired, episode) : undefined,
    lastNotifiedSeason: told?.season,
    lastNotifiedEpisode: told?.episode,
  }
}

let linking: Promise<void> | null = null

/**
 * Moves TMDB shows that are anime to AniList seasons, converting progress.
 * Never removes a title: a failed lookup leaves it on TMDB until the next run.
 */
export const linkAnimeShows = (): Promise<void> => {
  linking ??= (async () => {
    const shows = (await getAllMedia()).filter(
      (m): m is Show => isShow(m) && Boolean(m.tmdbId) && !m.anilistIds?.length && !m.animeChecked
    )
    for (const show of shows) {
      const link = await findAnimeByTmdbId(show.tmdbId!)
      // Network error or rate limit: stop, the rest link next run
      if (link === undefined) return
      const current = await getMediaById(show.id)
      if (!current || !isShow(current) || current.anilistIds?.length) continue
      // saveMedia, not updateMedia: a converted episode is not user activity for reminders
      await saveMedia(link ? { ...current, ...linkUpdates(current, link) } : { ...current, animeChecked: true })
    }
  })().finally(() => {
    linking = null
  })
  return linking
}

const selfCheckAnime = (): void => {
  const m = (id: number, episodes: number | null, status: string, year?: number): AniListMedia => ({
    id,
    format: 'TV',
    status,
    episodes,
    startDate: { year },
  })
  const tmdb = (counts: number[], season: number, episode: number, ended = false): TmdbAiring => ({
    seasons: counts.map((episodeCount, i) => ({ seasonNumber: i + 1, episodeCount })),
    latestAired: { season, episode },
    ended,
  })
  const latest = (link: AnimeLink | null) => `${link?.info.latestAired?.season}x${link?.info.latestAired?.episode}`

  // Attack on Titan: TMDB S3 holds two AniList entries, TMDB S4 three, the last one a special
  const aot = [m(4, 10, 'FINISHED', 2019), m(1, 25, 'FINISHED', 2013), m(3, 12, 'FINISHED', 2018), m(2, 12, 'FINISHED', 2017)]
  const link = toLink(orderSeasons(aot), tmdb([25, 12, 22], 3, 22, true), new Map([[1, 1], [2, 2], [3, 3], [4, 3]]))
  if (link?.anilistIds.join() !== '1,2,3,4') throw new Error('seasons follow air order')
  const at = convertTmdbProgress(3, 15, link.seasons)
  if (at?.season !== 4 || at.episode !== 3) throw new Error('TMDB S3E15 is anime S4E3')
  if (convertTmdbProgress(3, 12, link.seasons)?.season !== 3) throw new Error('last episode of a cour stays')
  if (convertTmdbProgress(9, 1, link.seasons) !== null) throw new Error('unmapped season keeps old numbers')
  if (!link.info.ended || latest(link) !== '4x10') throw new Error('TMDB S3E22 is anime S4E10')
  const finalChapters = [...aot, m(5, 16, 'FINISHED', 2020), m(6, 12, 'FINISHED', 2022), m(7, 1, 'FINISHED', 2023)]
  const ended = toLink(
    orderSeasons(finalChapters),
    tmdb([25, 12, 22, 28], 4, 28, true),
    new Map([[1, 1], [2, 2], [3, 3], [4, 3], [5, 4], [6, 4], [7, 4]])
  )
  if (latest(ended) !== '7x1') throw new Error('ended TMDB show counts the special TMDB has no episode for')

  // Ao no Hako: ARM says TMDB S2, TMDB keeps it in S1
  const merged = toLink([m(1, 25, 'FINISHED', 2024), m(2, 12, 'RELEASING', 2026)], tmdb([37], 1, 35), new Map([[1, 1], [2, 2]]))
  if (latest(merged) !== '2x10' || merged?.info.ended) throw new Error('TMDB S1E35 is anime S2E10')
  // Prince of Tennis: the linked entry is TMDB S3 only, so its episodes start there
  const third = toLink([m(1, 13, 'RELEASING', 2026)], tmdb([13, 13, 13], 3, 12), new Map([[1, 3]]))
  if (latest(third) !== '1x12') throw new Error('ARM season anchors the count')
  // No ARM seasons: count across TMDB seasons
  const counted = toLink([m(1, 12, 'FINISHED', 2014), m(2, 12, 'FINISHED', 2015), m(3, 12, 'RELEASING', 2018)], tmdb([12, 12, 12], 3, 5))
  if (latest(counted) !== '3x5') throw new Error('TMDB S3E5 counts across seasons')
  // Chiikawa: AniList has no episode count, TMDB has 382 aired
  const long = toLink([m(1, null, 'RELEASING', 2022)], tmdb([382], 1, 382), new Map([[1, 1]]))
  if (latest(long) !== '1x382' || long?.info.seasons[0].episodeCount !== 382) throw new Error('unknown count runs to TMDB')

  // TMDB counts a recap: it stays in the season instead of starting the next
  const recap = toLink([m(1, 12, 'FINISHED', 2024), m(2, 12, 'NOT_YET_RELEASED')], tmdb([13], 1, 13), new Map([[1, 1]]))
  if (latest(recap) !== '1x12' || recap?.info.totalSeasons !== 2) throw new Error('unstarted season gets no episodes')
  const own = toLink(
    [m(1, 12, 'FINISHED', 2022), m(2, 13, 'FINISHED', 2022), m(3, 12, 'RELEASING', 2023)],
    tmdb([26, 12], 1, 26),
    new Map([[1, 1], [2, 1], [3, 2]])
  )
  if (latest(own) !== '2x13') throw new Error('extra episode stays out of the entry TMDB has as S2')

  // TMDB still running wins over AniList finished: Vinland Saga waits for more
  const running = toLink([m(1, 24, 'FINISHED', 2019), m(2, 24, 'FINISHED', 2023)], tmdb([24, 24], 2, 24), new Map([[1, 1], [2, 2]]))
  if (running?.info.ended || latest(running) !== '2x24') throw new Error('TMDB returning series is not ended')
  // TMDB behind AniList: TMDB's count is used
  const behind = toLink([m(1, 12, 'FINISHED', 2022), m(2, 12, 'FINISHED', 2026)], tmdb([12, 12], 2, 11), new Map([[1, 1], [2, 2]]))
  if (latest(behind) !== '2x11') throw new Error('TMDB aired count is used')
  // Ended on TMDB with an announced AniList season: aired up to the last finished one, not ended for good
  const announced = toLink(
    [m(1, 12, 'FINISHED', 2022), m(2, 12, 'FINISHED', 2023), m(3, null, 'NOT_YET_RELEASED')],
    tmdb([24], 1, 24, true),
    new Map([[1, 1], [2, 1]])
  )
  if (latest(announced) !== '2x12' || announced?.info.totalSeasons !== 3) throw new Error('announced season is counted, not aired')

  if (announced.info.ended) throw new Error('announced season means not ended')
  const airing = toLink([m(1, 12, 'RELEASING', 2026)], tmdb([12], 1, 12, true), new Map([[1, 1]]))
  if (airing?.info.ended) throw new Error('AniList still airing means not ended')

  const unaired: TmdbAiring = { seasons: [], latestAired: null, ended: false }
  if (toLink([m(1, 12, 'NOT_YET_RELEASED')], unaired)?.info.latestAired !== null) throw new Error('nothing aired yet')
  if (toLink([m(1, 12, 'RELEASING', 2026)], tmdb([12], 1, 1))?.info.latestAired?.episode !== 1) {
    throw new Error('first episode aired')
  }
}

selfCheckAnime()
