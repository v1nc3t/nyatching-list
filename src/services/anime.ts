import { getAiredEpisodeCountForSeason, type TMDBShowInfo } from './tmdb'
import { getAllMedia, getMediaById, saveMedia } from '../storage'
import { Show, isShow } from '../types'

// TMDB lumps anime cours into long seasons. AniList keeps each cour or sequel as its own
// entry, so an anime's seasons are its TV/ONA entries in air order.
// ARM maps a TMDB id to those entries: https://arm.haglund.dev
// Both send CORS headers, so no host_permissions: adding some would disable the extension on update until approved.

const ARM_URL = 'https://arm.haglund.dev/api/v2/themoviedb'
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
  nextAiringEpisode?: { episode: number } | null
  /** Schedule entries, aired or not: AniList's notYetAired: false does not filter. Top-level entries only. */
  airingSchedule?: { nodes: { episode: number; airingAt: number }[] } | null
  relations?: { edges: { relationType: string; node: AniListMedia }[] }
}

export interface AnimeSeason {
  anilistId: number
  malId?: number
  /** TMDB season this entry sits in, from ARM. Only used to convert old progress. */
  tmdbSeason?: number
  /** Planned episodes, or aired ones while the count is unknown. */
  episodes: number
  aired: number
  done: boolean
}

export interface AnimeLink {
  anilistIds: number[]
  malId?: number
  seasons: AnimeSeason[]
  info: TMDBShowInfo
}

const FIELDS = 'id idMal format status episodes startDate { year month day } nextAiringEpisode { episode }'
// AniList returns at most 25 schedule entries per anime here
const QUERY = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) {
  ${FIELDS} airingSchedule(notYetAired: false, perPage: 25) { nodes { episode airingAt } }
  relations { edges { relationType node { ${FIELDS} } } } } } }`
const PAGE_SIZE = 50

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

/** Loads AniList entries into the cache, 50 per request. false when a request failed. */
export const prefetchAnime = async (ids: number[]): Promise<boolean> => {
  const now = Date.now()
  const missing = [...new Set(ids)].filter((id) => (mediaCache.get(id)?.at ?? 0) <= now - CACHE_MS)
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

/** Highest episode whose air time has passed, from the schedule. undefined without one. */
const lastScheduledAired = (m: AniListMedia, now: number): number | undefined => {
  const aired = (m.airingSchedule?.nodes ?? []).filter((n) => n.airingAt * 1000 <= now).map((n) => n.episode)
  return aired.length ? Math.max(...aired) : undefined
}

const toSeason = (m: AniListMedia, tmdbSeason?: number, now = Date.now()): AnimeSeason => {
  const done = DONE_STATUSES.includes(m.status ?? '')
  const next = m.nextAiringEpisode?.episode
  // No next episode while releasing: the last one aired but AniList has not marked it finished,
  // or the schedule is partial. Read the schedule; counting 0 hid that episode from release checks.
  // shortcut: only the first 25 schedule entries come back, so very long shows without a next episode undercount
  const scheduled = next ? undefined : lastScheduledAired(m, now)
  const aired = next
    ? next - 1
    : done
      ? m.episodes ?? scheduled ?? 0
      : scheduled ?? (m.status === 'HIATUS' ? m.episodes ?? 0 : 0)
  return { anilistId: m.id, malId: m.idMal ?? undefined, tmdbSeason, episodes: m.episodes || aired, aired, done }
}

/** Same shape as the TMDB info, so progress and release checks work unchanged. */
export const seasonsToShowInfo = (seasons: AnimeSeason[]): TMDBShowInfo | null => {
  if (!seasons.length) return null
  const list = seasons.map((s, i) => ({ seasonNumber: i + 1, episodeCount: s.episodes }))
  const lastAired = seasons.findLastIndex((s) => s.aired > 0)
  const withEpisodes = list.filter((s) => s.episodeCount > 0)
  const lastSeason = (withEpisodes.length ? withEpisodes : list).at(-1)!
  return {
    totalSeasons: seasons.length,
    seasons: list,
    lastSeason: { ...lastSeason, episodeCount: Math.max(1, lastSeason.episodeCount) },
    latestAired: lastAired >= 0 ? { season: lastAired + 1, episode: seasons[lastAired].aired } : null,
    ended: seasons.every((s) => s.done),
  }
}

const toLink = (ordered: AniListMedia[], tmdbSeasons = new Map<number, number>()): AnimeLink | null => {
  const seasons = ordered.map((m) => toSeason(m, tmdbSeasons.get(m.id)))
  const info = seasonsToShowInfo(seasons)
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
  const media = await fetchAniList([...tmdbSeasons.keys()])
  if (!media) return undefined
  // A special TMDB counts inside a season (e.g. Attack on Titan Final Chapters) is a season too
  const keep = (m: AniListMedia) => isSeason(m) || (tmdbSeasons.has(m.id) && m.format !== 'MOVIE')
  return toLink(orderSeasons(media, keep), tmdbSeasons)
}

/** Live info for a linked anime. anilistIds grows when a new sequel shows up. */
export const getAnimeShowInfo = async (anilistIds: number[]): Promise<AnimeLink | null> => {
  if (!(await prefetchAnime(anilistIds))) return null
  // Keep the stored order so saved progress never shifts; only append new sequels
  const stored = anilistIds.map((id) => mediaCache.get(id)?.media)
  // A missing entry would shift every later season number, so give no info instead
  if (stored.some((m) => !m)) return null
  return toLink(withSequel(stored as AniListMedia[]))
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
  const m = (id: number, episodes: number | null, status: string, year?: number, next?: number): AniListMedia => ({
    id,
    format: 'TV',
    status,
    episodes,
    startDate: { year },
    nextAiringEpisode: next ? { episode: next } : null,
  })
  // Attack on Titan: TMDB S3 holds two AniList entries
  const link = toLink(
    orderSeasons([m(4, 10, 'FINISHED', 2019), m(1, 25, 'FINISHED', 2013), m(3, 12, 'FINISHED', 2018), m(2, 12, 'FINISHED', 2017)]),
    new Map([[1, 1], [2, 2], [3, 3], [4, 3]])
  )
  if (link?.anilistIds.join() !== '1,2,3,4') throw new Error('seasons follow air order')
  const at = convertTmdbProgress(3, 15, link.seasons)
  if (at?.season !== 4 || at.episode !== 3) throw new Error('TMDB S3E15 is anime S4E3')
  if (convertTmdbProgress(3, 12, link.seasons)?.season !== 3) throw new Error('last episode of a cour stays')
  if (convertTmdbProgress(9, 1, link.seasons) !== null) throw new Error('unmapped season keeps old numbers')
  if (!link.info.ended || link.info.latestAired?.season !== 4) throw new Error('finished franchise ended')

  const airing = seasonsToShowInfo([toSeason(m(1, 28, 'FINISHED', 2023)), toSeason(m(2, null, 'RELEASING', 2026, 6))])
  if (airing?.latestAired?.season !== 2 || airing.latestAired.episode !== 5 || airing.ended) {
    throw new Error('releasing season counts aired episodes')
  }
  // Last episode aired, AniList still says releasing and has no next episode
  const now = Date.UTC(2026, 11, 17) / 1000
  const schedule = (eps: number[], aired: number) => ({
    nodes: eps.map((episode) => ({ episode, airingAt: episode <= aired ? now - 86400 * (aired - episode + 1) : now + 86400 }))
  })
  const finale = toSeason({ ...m(2, 12, 'RELEASING', 2026), airingSchedule: schedule([10, 11, 12], 12) }, undefined, now * 1000)
  if (finale.aired !== 12) throw new Error('aired finale counts while AniList still says releasing')
  const partial = toSeason({ ...m(2, 24, 'HIATUS', 2026), airingSchedule: schedule([11, 12, 13], 12) }, undefined, now * 1000)
  if (partial.aired !== 12) throw new Error('future schedule entries are not aired')
  if (toSeason(m(2, 24, 'HIATUS', 2026), undefined, now * 1000).aired !== 24) throw new Error('hiatus without schedule keeps planned count')

  const announced = seasonsToShowInfo([toSeason(m(1, 12, 'FINISHED', 2023)), toSeason(m(2, null, 'NOT_YET_RELEASED'))])
  if (announced?.totalSeasons !== 2 || announced.latestAired?.season !== 1 || announced.ended) {
    throw new Error('announced season is counted, not aired')
  }
}

selfCheckAnime()
