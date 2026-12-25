import type { TMDBAiredEpisode } from './aired-episode'
import { lastAiredIn, statusAfterShowProgress } from './show-info'
import { completeShowInfo, getTMDBDetails, REQUEST_TIMEOUT_MS, type TMDBShowInfo } from './tmdb'
import {
  beforeMisplaced,
  canHoldTmdb,
  isMisplaced,
  latestAnimeEpisode,
  placeEpisode,
  toAnimeProgress,
  toTmdbProgress,
  type AnimeSeason,
} from './season-map'
import { isStoryUnfinished } from './story'
import { editMedia, getAllMedia } from '../storage'
import { Show, isShow } from '../types'

// TMDB lumps anime cours into long seasons. AniList keeps each cour or sequel as its own
// entry, so an anime's seasons are its TV/ONA entries in air order.
// What has aired and whether the show ended still come from TMDB, moved onto those seasons:
// AniList's airing data missed new episodes and called shows finished that TMDB still runs.
// A show TMDB calls ended is only over when AniList has nothing more to come either.
// ARM maps a TMDB id to those entries: https://arm.haglund.dev
// Both send CORS headers, so no host_permissions: adding some would disable the extension on update until approved.

const ARM_URL = 'https://arm.haglund.dev/api/v2/themoviedb'
const ARM_IDS_URL = 'https://arm.haglund.dev/api/v2/ids'
const ANILIST_URL = 'https://graphql.anilist.co'
const SEASON_FORMATS = ['TV', 'TV_SHORT', 'ONA']
const DONE_STATUSES = ['FINISHED', 'CANCELLED']

interface ArmEntry {
  anilist?: number | null
  themoviedb?: number | null
  'themoviedb-season'?: number | null
}

type FuzzyDate = { year?: number | null; month?: number | null; day?: number | null }

interface AniListMedia {
  id: number
  idMal?: number | null
  /** ANIME, or MANGA for manga and novels. */
  type?: string | null
  format?: string | null
  status?: string | null
  episodes?: number | null
  /** Minutes per episode. */
  duration?: number | null
  chapters?: number | null
  startDate?: FuzzyDate
  endDate?: FuzzyDate
  relations?: { edges: { relationType: string; node: AniListMedia }[] }
}

export interface AnimeLink {
  anilistIds: number[]
  malId?: number
  seasons: AnimeSeason[]
  /** In AniList seasons. */
  info: TMDBShowInfo
  /** The same show in TMDB seasons. */
  tmdb: TMDBShowInfo
}

const FIELDS =
  'id idMal type format status episodes duration chapters startDate { year month day } endDate { year month day }'
const QUERY = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) {
  ${FIELDS} relations { edges { relationType(version: 2) node { ${FIELDS} } } } } } }`
const PAGE_SIZE = 50
const ARM_BATCH = 100

const fetchAniList = async (ids: number[]): Promise<AniListMedia[] | null> => {
  try {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { ids } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
/** Where ARM puts each AniList entry on TMDB; null when it does not say. */
const armCache = new Map<number, { show: number | null; season: number | null; at: number }>()

/** TMDB seasons for AniList entries, 100 per request. Answers come back in the order asked. */
const fetchArmSeasons = async (ids: number[]): Promise<void> => {
  try {
    const res = await fetch(ARM_IDS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ids.map((anilist) => ({ anilist }))),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) return
    const data = await res.json()
    if (!Array.isArray(data)) return
    const now = Date.now()
    ids.forEach((id, i) => {
      const entry = data[i] as ArmEntry | null
      armCache.set(id, { show: entry?.themoviedb ?? null, season: entry?.['themoviedb-season'] ?? null, at: now })
    })
  } catch (err) {
    console.error('ARM Error:', err)
  }
}

const stale = (ids: number[], cache: Map<number, { at: number }>): number[] =>
  [...new Set(ids)].filter((id) => (cache.get(id)?.at ?? 0) <= Date.now() - CACHE_MS)

/** ARM failing only loses the season anchors: TMDB episodes are then counted across seasons. */
const prefetchArm = async (ids: number[]): Promise<void> => {
  const missing = stale(ids, armCache)
  for (let i = 0; i < missing.length; i += ARM_BATCH) await fetchArmSeasons(missing.slice(i, i + ARM_BATCH))
}

/** Films and specials that are out and continue a story. Only their own page says what follows them. */
const finishedFilms = (list: AniListMedia[]): AniListMedia[] =>
  list.flatMap((m) =>
    (m.relations?.edges ?? [])
      .filter((e) => e.relationType === 'SEQUEL' && e.node.type === 'ANIME' && !isSeason(e.node) && isDone(e.node))
      .map((e) => e.node)
  )

/** The longest chain of films followed: Demon Slayer has two so far. */
const MAX_FILMS = 4

/** Loads AniList entries, films that follow them and TMDB seasons into the cache. false when an AniList request failed. */
export const prefetchAnime = async (ids: number[]): Promise<boolean> => {
  await prefetchArm(ids)
  let next = ids
  for (let i = 0; i <= MAX_FILMS && next.length; i++) {
    if (!(await prefetchMedia(next))) return false
    next = finishedFilms(next.flatMap((id) => mediaCache.get(id)?.media ?? [])).map((m) => m.id)
  }
  return true
}

const prefetchMedia = async (ids: number[]): Promise<boolean> => {
  const now = Date.now()
  const missing = stale(ids, mediaCache)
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
    const res = await fetch(`${ARM_URL}?id=${tmdbId}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data) ? data : null
  } catch (err) {
    console.error('ARM Error:', err)
    return null
  }
}

const NOTHING_AIRED: TMDBShowInfo = {
  totalSeasons: 1,
  seasons: [],
  lastSeason: { seasonNumber: 1, episodeCount: 1 },
  latestAired: null,
  ended: false,
}

/** TMDB's aired episodes and status. null when TMDB did not answer. */
const fetchTmdbAiring = async (tmdbId: number): Promise<TMDBShowInfo | null> => {
  try {
    const details = await getTMDBDetails(tmdbId, 'show')
    if (!details) return null
    return (await completeShowInfo(tmdbId, details)) ?? NOTHING_AIRED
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
const isDone = (m: AniListMedia): boolean => DONE_STATUSES.includes(m.status ?? '')

/**
 * Appends the sequel of the last season when AniList has it but the list lacks it. Not when ARM
 * knows it as a special or another show on TMDB: BAKI and Baki Hanma each have their own page.
 */
const withSequel = async (list: AniListMedia[]): Promise<AniListMedia[]> => {
  const sequel = list.at(-1)?.relations?.edges.find(
    (e) => e.relationType === 'SEQUEL' && isSeason(e.node) && !list.some((m) => m.id === e.node.id)
  )?.node
  if (!sequel) return list
  await prefetchArm([sequel.id])
  return armCache.get(sequel.id)?.show ? list : [...list, sequel]
}

const endOf = ({ endDate, startDate }: AniListMedia): number | undefined => {
  const d = endDate?.year ? endDate : startDate
  return d?.year ? new Date(d.year, (d.month ?? 12) - 1, d.day ?? 28).getTime() : undefined
}

/** More of the story is announced, airing or likely. Reads what prefetchAnime loaded for these entries. */
const hasMoreToCome = (entries: AniListMedia[]): boolean => {
  const story = entries.map((m) => mediaCache.get(m.id)?.media ?? m)
  let films = story
  for (let i = 0; i < MAX_FILMS && films.length; i++) {
    films = finishedFilms(films).map((m) => mediaCache.get(m.id)?.media ?? m)
    story.push(...films.filter((film) => !story.some((m) => m.id === film.id)))
  }
  const edges = story.flatMap((m) => m.relations?.edges ?? [])
  // Any form counts: Solo Leveling goes on with a film
  if (edges.some((e) => e.relationType === 'SEQUEL' && e.node.type === 'ANIME' && !isDone(e.node))) return true

  const out = story.filter(isDone)
  const ends = out.map(endOf).filter((end): end is number => end !== undefined)
  return isStoryUnfinished({
    sources: edges
      .filter((e) => e.relationType === 'SOURCE')
      .map(({ node }) => ({ status: node.status, chapters: node.format === 'MANGA' ? node.chapters : null })),
    minutes: out.reduce((total, m) => total + (m.episodes ?? 0) * (m.duration ?? 24), 0),
    lastAired: ends.length ? Math.max(...ends) : undefined,
  })
}

const toSeason = (m: AniListMedia, tmdbSeason?: number): AnimeSeason => ({
  anilistId: m.id,
  malId: m.idMal ?? undefined,
  tmdbSeason,
  episodes: m.episodes ?? 0,
  // Cancelled before it had a date: it never aired
  started: m.status !== 'NOT_YET_RELEASED' && !(m.status === 'CANCELLED' && !m.startDate?.year),
  done: isDone(m),
})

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
  tmdb: TMDBShowInfo,
  tmdbSeasons = new Map<number, number>()
): AnimeLink | null => {
  const seasons = ordered.map((m) => toSeason(m, tmdbSeasons.get(m.id)))
  const ended = tmdb.ended && seasons.every((s) => s.done) && !hasMoreToCome(ordered)
  const info = seasonsToShowInfo(seasons, latestAnimeEpisode(seasons, tmdb), ended)
  if (!info) return null
  return { anilistIds: seasons.map((s) => s.anilistId), malId: seasons[0].malId, seasons, info, tmdb }
}

/**
 * Anime seasons for a TMDB show. null: not an anime, or AniList lacks episodes TMDB has, so it keeps
 * TMDB seasons. undefined: lookup failed, try later.
 */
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
  const entries = media.filter((m) => isSeason(m) || m.format !== 'MOVIE').sort((a, b) => startKey(a) - startKey(b))
  const ordered = await withSequel(entries)
  if (!(await prefetchAnime(ordered.map((m) => m.id)))) return undefined
  const link = toLink(ordered, tmdb, tmdbSeasons)
  return link && canHoldTmdb(link.seasons, tmdb) ? link : null
}

/** Live info for a linked anime. anilistIds grows when a new sequel shows up. null when a lookup failed. */
export const getAnimeShowInfo = async (anilistIds: number[], tmdbId: number): Promise<AnimeLink | null> => {
  const [loaded, tmdb] = await Promise.all([prefetchAnime(anilistIds), fetchTmdbAiring(tmdbId)])
  if (!loaded || !tmdb) return null
  // Older versions appended sequels that are another show on TMDB
  const ids = [...anilistIds]
  const isOther = (id: number) => {
    const show = armCache.get(id)?.show
    return Boolean(show && show !== tmdbId)
  }
  while (ids.length > 1 && isOther(ids[ids.length - 1])) ids.pop()
  // Keep the stored order so saved progress never shifts; only append new sequels.
  // AniList can delete an entry: its place stays, with an unknown episode count.
  const stored = ids.map((id): AniListMedia => mediaCache.get(id)?.media ?? { id, status: 'RELEASING' })
  const tmdbSeasons = new Map<number, number>()
  for (const id of ids) {
    const season = armCache.get(id)?.season
    if (season && season > 0) tmdbSeasons.set(id, season)
  }
  const ordered = await withSequel(stored)
  // A sequel added just now has not been read itself
  if (ordered.length > stored.length && !(await prefetchAnime(ordered.map((m) => m.id)))) return null
  return toLink(ordered, tmdb, tmdbSeasons)
}

const progressOf = (show: Show): TMDBAiredEpisode => ({ season: show.currentSeason, episode: show.currentEpisode })

/** What to save when a show moves to other seasons. The totals and told episode were in the old ones. */
const renumber = (at: TMDBAiredEpisode, link: AnimeLink | null, info: TMDBShowInfo | null) => {
  const aired = info ? lastAiredIn(info, at.season) : undefined
  return {
    anilistIds: link?.anilistIds,
    malId: link?.malId,
    animeChecked: link ? undefined : true,
    currentSeason: at.season,
    currentEpisode: at.episode,
    totalSeasons: info?.totalSeasons,
    totalEpisodes: aired ? Math.max(aired, at.episode) : undefined,
    lastNotifiedSeason: undefined,
    lastNotifiedEpisode: undefined,
  } satisfies Partial<Show>
}

/** Updates that move a show from TMDB seasons to AniList seasons. */
export const linkUpdates = (show: Show, link: AnimeLink): Partial<Show> => {
  if (show.currentSeason < 1) return renumber(progressOf(show), link, link.info)
  const at = toAnimeProgress(progressOf(show), link.seasons, link.tmdb)
  // Older than the first AniList entry: TMDB seasons are the only ones that hold it
  return at ? renumber(at, link, link.info) : { animeChecked: true }
}

/** What to save when progress moves to other seasons, and the show's info in those seasons. */
type Moved = { updates: Partial<Show>; info: TMDBShowInfo }

/** TMDB aired episodes that these AniList entries lack. */
const hasMissing = ({ tmdb, seasons }: AnimeLink): boolean =>
  Boolean(tmdb.latestAired && placeEpisode(tmdb.latestAired, seasons, tmdb)?.missing)

/** Updates that put progress an older version misplaced back where it was. null when nothing to do. */
const repairUpdates = (show: Show, link: AnimeLink): Moved | null => {
  if (!isMisplaced(progressOf(show), link.seasons)) return null
  const original = beforeMisplaced(progressOf(show), link.seasons, link.tmdb)
  if (!original) return null
  if (hasMissing(link)) return { updates: renumber(original, null, link.tmdb), info: link.tmdb }
  const at = toAnimeProgress(original, link.seasons, link.tmdb)
  if (!at || isMisplaced(at, link.seasons)) return null
  // The wrong place looked like a new episode was out, so a caught up show was moved to watching
  const status = statusAfterShowProgress({
    status: show.status,
    season: at.season,
    episode: at.episode,
    nextSeason: at.season,
    nextEpisode: at.episode,
    info: link.info,
  })
  const updates = { ...renumber(at, link, link.info), ...(show.status === 'watching' ? { status } : {}) }
  return { updates, info: link.info }
}

/**
 * A linked show whose saved progress fits no season, or whose AniList entries no longer hold what
 * TMDB aired, moves before anything is decided from it. null: nothing to move. undefined: lookup failed.
 */
export const moveUpdates = async (show: Show, old: AnimeLink): Promise<Moved | null | undefined> => {
  const repaired = repairUpdates(show, old)
  if (repaired) return repaired
  if (!hasMissing(old)) return null
  // ARM may know the new season even when no AniList sequel leads to it
  const link = await findAnimeByTmdbId(show.tmdbId!)
  if (link === undefined) return undefined
  const inTmdb = show.currentSeason < 1 ? progressOf(show) : toTmdbProgress(progressOf(show), old.seasons, old.tmdb)
  if (!inTmdb) return null
  if (link) {
    const updates = linkUpdates({ ...show, currentSeason: inTmdb.season, currentEpisode: inTmdb.episode }, link)
    if (updates.anilistIds) return { updates, info: link.info }
  }
  return { updates: renumber(inTmdb, null, old.tmdb), info: old.tmdb }
}

let linking: Promise<void> | null = null

/** Neither the user nor another page changed the progress, status or seasons in between. */
export const isUnchanged = (a: Show, b: Show): boolean =>
  a.status === b.status &&
  a.currentSeason === b.currentSeason &&
  a.currentEpisode === b.currentEpisode &&
  a.anilistIds?.join() === b.anilistIds?.join()

/** Saves updates worked out from `show`, unless the user changed or deleted it meanwhile. */
const saveNumbering = (show: Show, updates: Partial<Show>) =>
  editMedia(show.id, (current) =>
    isShow(current) && isUnchanged(current, show)
      ? // A converted episode is not user activity for reminders
        { ...updates, lastActivityAt: current.lastActivityAt ?? current.updatedAt }
      : null
  )

/**
 * Moves TMDB shows that are anime to AniList seasons, converting progress.
 * Never removes a title: a failed lookup leaves it for the next run.
 */
export const linkAnimeShows = (): Promise<void> => {
  linking ??= (async () => {
    const shows = (await getAllMedia()).filter(
      (m): m is Show => isShow(m) && Boolean(m.tmdbId) && !m.anilistIds?.length && !m.animeChecked
    )
    for (const show of shows) {
      const link = await findAnimeByTmdbId(show.tmdbId!)
      // One title that always fails must not keep the rest from linking
      if (link === undefined) continue
      await saveNumbering(show, link ? linkUpdates(show, link) : { animeChecked: true })
    }
  })().finally(() => {
    linking = null
  })
  return linking
}

/** Repairs progress v2.4.4 and older put in a season it does not fit, like Blue Lock S1 E38. */
export const repairAnimeShows = async (): Promise<void> => {
  const linked = (await getAllMedia()).filter(
    (m): m is Show => isShow(m) && Boolean(m.tmdbId) && Boolean(m.anilistIds?.length)
  )
  await prefetchAnime(linked.flatMap((show) => show.anilistIds!))
  for (const show of linked) {
    const media = show.anilistIds!.map((id) => mediaCache.get(id)?.media)
    if (media.some((m) => !m) || !isMisplaced(progressOf(show), media.map((m) => toSeason(m!)))) continue
    const link = await getAnimeShowInfo(show.anilistIds!, show.tmdbId!)
    const repaired = link && repairUpdates(show, link)
    if (repaired) await saveNumbering(show, repaired.updates)
  }
}
