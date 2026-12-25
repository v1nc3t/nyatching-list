import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { alarms, store, toasts } from './fake-browser'
import { checkReminders, checkShowReleases } from '../src/background/release-poll'
import { linkAnimeShows, repairAnimeShows } from '../src/services/anime'
import { compareAiredEpisodes as compare, type TMDBAiredEpisode } from '../src/services/aired-episode'
import { episodeStep, seasonStep, stepEpisode } from '../src/services/progress'
import type { TMDBShowInfo } from '../src/services/show-info'
import { addMedia, deleteMedia, getAllMedia, mergeMedia, saveSettings, updateMedia } from '../src/storage'
import type { NotificationItem, Show } from '../src/types'

// Node 22 has no Web Locks
if (!navigator.locks) {
  const tail = new Map<string, Promise<unknown>>()
  const request = (name: string, run: () => Promise<unknown>) => {
    const result = (tail.get(name) ?? Promise.resolve()).then(run, run)
    tail.set(name, result)
    return result
  }
  Object.defineProperty(navigator, 'locks', { value: { request } })
}

type Season = { count: number; first?: number }
type TmdbShow = { seasons: Season[]; latest: TMDBAiredEpisode | null; ended?: boolean; status?: number }
type Entry = {
  id: number; status?: string; episodes?: number | null; year?: number; sequel?: Entry
  format?: string; source?: { status: string; chapters?: number; format?: string }
}
let tmdb: Record<number, TmdbShow> = {}
let arm: Record<number, { anilist: number; season: number }[]> = {}
let anilist: Record<number, Entry> = {}
let online = true
let onRequest = async (_url: string) => {}

const node = (e: Entry): object => ({
  id: e.id, type: 'ANIME', format: e.format ?? 'TV', status: e.status ?? 'FINISHED', episodes: e.episodes ?? null,
  duration: 24, startDate: { year: e.year ?? 2020 },
  relations: {
    edges: [
      ...(e.sequel ? [{ relationType: 'SEQUEL', node: node(e.sequel) }] : []),
      ...(e.source ? [{ relationType: 'SOURCE', node: { id: 9000 + e.id, type: 'MANGA', format: 'MANGA', ...e.source } }] : []),
    ],
  },
})

globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const url = String(input)
  await onRequest(url)
  if (!online) throw new TypeError('NetworkError')
  const body = init?.body ? JSON.parse(String(init.body)) : null
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
  if (url.includes('graphql.anilist.co')) {
    const media = (body.variables.ids as number[]).filter((id) => anilist[id]).map((id) => node(anilist[id]))
    return json({ data: { Page: { media } } })
  }
  if (url.endsWith('/v2/ids')) {
    const all = Object.entries(arm).flatMap(([show, list]) => list.map((e) => ({ ...e, show: Number(show) })))
    return json(body.map(({ anilist: id }: { anilist: number }) => {
      const e = all.find((x) => x.anilist === id)
      return e ? { anilist: id, themoviedb: e.show, 'themoviedb-season': e.season } : null
    }))
  }
  if (url.includes('/themoviedb?id=')) {
    const id = Number(url.split('id=')[1])
    return json((arm[id] ?? []).map((e) => ({ anilist: e.anilist, themoviedb: id, 'themoviedb-season': e.season })))
  }
  const [, id, season] = url.match(/\/tv\/(\d+)(?:\/season\/(\d+))?/)!
  const show = tmdb[Number(id)]
  if (!show || show.status) return json({}, show?.status ?? 404)
  const { latest } = show
  if (!season) {
    return json({
      status: show.ended ? 'Ended' : 'Returning Series',
      number_of_seasons: show.seasons.length,
      seasons: show.seasons.map((s, i) => ({ season_number: i + 1, episode_count: s.count })),
      last_episode_to_air: latest && { season_number: latest.season, episode_number: latest.episode },
    })
  }
  const { count, first = 1 } = show.seasons[Number(season) - 1]
  return json({
    episodes: Array.from({ length: count }, (_, i) => ({ season_number: Number(season), episode_number: first + i }))
      .map((e) => ({ ...e, air_date: latest && compare({ season: e.season_number, episode: e.episode_number }, latest) <= 0 ? '2020-01-01' : '2999-01-01' })),
  })
}) as typeof fetch

const show = (id: number, over: Partial<Show> = {}): Show => ({
  id: String(id).padStart(5, '0'), title: `Show ${id}`, mediaType: 'show', status: 'waiting', watchingUrl: '',
  createdAt: 1, updatedAt: 1, lastActivityAt: 1, currentSeason: 1, currentEpisode: 1, tmdbId: id, animeChecked: true, ...over,
})
const setList = (list: Show[]) => (store.nyatching_list_media = list)
const saved = async () => (await getAllMedia()) as Show[]
const at = (s: Show) => `${s.currentSeason}x${s.currentEpisode}`
const log = () => (store.nyatching_notification_log ?? []) as NotificationItem[]

console.error = () => {}
beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key]
  toasts.length = 0
  alarms.clear()
  tmdb = {}
  arm = {}
  anilist = {}
  online = true
  onRequest = async () => {}
})

const EPISODES = ['1x1', '1x2', '2x1', '2x2', '3x1'].map((t) => {
  const [season, episode] = t.split('x').map(Number)
  return { season, episode }
})

test('waiting moves to watching exactly when something after the progress is out', async () => {
  // Every progress, every latest episode, every later latest episode, ended or not, alerts on or off
  const cases = EPISODES.flatMap((progress) =>
    [-1, 0, 1, 2, 3, 4].flatMap((from) =>
      [-1, 0, 1, 2, 3, 4].filter((to) => to >= from).flatMap((to) =>
        [true, false].flatMap((ended) => [true, false].map((notify) => ({ progress, from, to, ended, notify })))
      )
    )
  )
  const air = (key: 'from' | 'to') =>
    cases.forEach((c, i) => {
      tmdb[i + 1] = { seasons: [{ count: 2 }, { count: 2 }, { count: 1 }], latest: EPISODES[c[key]] ?? null, ended: c.ended }
    })
  setList(cases.map((c, i) => show(i + 1, { currentSeason: c.progress.season, currentEpisode: c.progress.episode, notify: c.notify })))

  air('from')
  await checkShowReleases()
  const first = await saved()
  air('to')
  await checkShowReleases()
  const second = await saved()
  assert.equal(second.length, cases.length)

  cases.forEach((c, i) => {
    const behind = (latest: number) => latest >= 0 && compare(EPISODES[latest], c.progress) > 0
    // Season not started at the first check, so its episode 1 cannot have been watched
    const unseen = c.progress.episode === 1 && (c.from < 0 || EPISODES[c.from].season < c.progress.season)
    const out = behind(c.to) || (unseen && c.to >= 0 && compare(EPISODES[c.to], c.progress) >= 0)
    assert.equal(first[i].status, behind(c.from) ? 'watching' : 'waiting', JSON.stringify(c))
    assert.equal(second[i].status, behind(c.from) || out ? 'watching' : 'waiting', JSON.stringify(c))
    assert.equal(at(second[i]), `${c.progress.season}x${c.progress.episode}`, 'a check never changes progress')
    const alerts = log().filter((n) => n.showId === second[i].id).length
    assert.equal(alerts, c.notify && second[i].status === 'watching' ? 1 : 0, JSON.stringify(c))
  })
  assert.equal(toasts.length, 2, 'two desktop alerts a day')
})

test('next up alerts once, when a show starts airing', async () => {
  tmdb[1] = { seasons: [{ count: 3 }], latest: null }
  tmdb[2] = { seasons: [{ count: 3 }], latest: { season: 1, episode: 1 } }
  setList([1, 2].map((id) => show(id, { status: 'next', currentSeason: 0, currentEpisode: 0 })))
  await checkShowReleases()
  assert.equal(log().length, 0)
  tmdb[1].latest = tmdb[2].latest = { season: 1, episode: 2 }
  await checkShowReleases()
  await checkShowReleases()
  assert.deepEqual(log().map((n) => n.title), ['Show 1'])
  assert.deepEqual((await saved()).map((s) => s.status), ['next', 'next'])
})

test('offline changes nothing and retries soon; a title removed from TMDB does not', async () => {
  tmdb[1] = { seasons: [{ count: 9 }], latest: { season: 1, episode: 5 } }
  setList([show(1), show(2)])
  online = false
  await checkShowReleases()
  assert.deepEqual((await saved()).map((s) => s.status), ['waiting', 'waiting'])
  const last = () => (store.nyatching_settings as { lastReleaseCheckAt: number }).lastReleaseCheckAt
  assert.ok(Date.now() - last() > 23 * 60 * 60 * 1000)
  online = true
  await checkShowReleases()
  assert.deepEqual((await saved()).map((s) => s.status), ['watching', 'waiting'])
  assert.ok(Date.now() - last() < 60_000, 'show 2 is a 404, not a failure')
})

test('the user wins over a check that is still running', async () => {
  for (const id of [1, 2, 3]) tmdb[id] = { seasons: [{ count: 9 }], latest: { season: 1, episode: 5 } }
  setList([show(1), show(2), show(3)])
  onRequest = async (url) => {
    if (url.endsWith('/tv/1')) await updateMedia({ id: '00001', status: 'dropped' })
    if (url.endsWith('/tv/2')) await deleteMedia('00002')
  }
  await checkShowReleases()
  assert.deepEqual((await saved()).map((s) => `${s.tmdbId} ${s.status}`), ['1 dropped', '3 watching'])
  assert.deepEqual(log().map((n) => n.title), ['Show 3'])
})

test('writes at the same time all count', async () => {
  setList([show(1, { status: 'watching', totalEpisodes: 50 })])
  tmdb[1] = { seasons: [{ count: 50 }], latest: { season: 1, episode: 50 } }
  const added = Array.from({ length: 20 }, (_, i) =>
    addMedia({ mediaType: 'show', title: `New ${i}`, currentSeason: 1, currentEpisode: 1 })
  )
  // Ten quick presses of +, all from the card as it was before the first
  const card = (await saved())[0]
  const presses = Array.from({ length: 10 }, () => stepEpisode(card, 1))
  const settings = [saveSettings({ newSeasonCheckIntervalHours: 6 }), saveSettings({ lastReminderCheckAt: 5 })]
  await Promise.all([...added, ...presses, ...settings])
  const list = await saved()
  assert.equal(list.length, 21)
  assert.equal(at(list[0]), '1x11')
  const { newSeasonCheckIntervalHours, lastReminderCheckAt } = store.nyatching_settings as Record<string, number>
  assert.deepEqual([newSeasonCheckIntervalHours, lastReminderCheckAt], [6, 5])
})

test('overlapping reminder checks remind once', async () => {
  setList([show(1, { status: 'watching' })])
  await Promise.all([checkReminders(), checkReminders()])
  await checkReminders()
  assert.equal(log().length, 1)
})

test('every step ends in the right status', () => {
  for (const latest of EPISODES) {
    for (const ended of [true, false]) {
      for (const totalSeasons of [latest.season, 3]) {
        const info: TMDBShowInfo = {
          totalSeasons, ended, latestAired: latest,
          seasons: [2, 2, 1].map((episodeCount, i) => ({ seasonNumber: i + 1, episodeCount })),
          lastSeason: { seasonNumber: 3, episodeCount: 1 },
        }
        for (const from of [{ season: 0, episode: 0 }, ...EPISODES]) {
          for (const status of ['watching', 'waiting', 'next', 'completed', 'dropped'] as const) {
            if ((from.season === 0) !== (status === 'next')) continue
            const s = show(1, { status, currentSeason: from.season, currentEpisode: from.episode })
            for (const updates of [episodeStep(s, 1, info), episodeStep(s, -1, info), seasonStep(s, 1, info), seasonStep(s, -1, info)]) {
              if (!Object.keys(updates).length) continue
              const to = { season: updates.currentSeason!, episode: updates.currentEpisode! }
              const what = JSON.stringify({ latest, ended, totalSeasons, from, status, updates })
              assert.ok(compare(to, latest) <= 0 || compare(to, from) <= 0 || to.episode === 1, what)
              if (status === 'dropped') assert.equal(updates.status, 'dropped', what)
              else if (to.season === 0) assert.equal(updates.status, 'next', what)
              else if (compare(to, latest) < 0) assert.equal(updates.status === 'waiting', status === 'waiting' && compare(to, from) === 0, what)
              else assert.equal(updates.status, ended && totalSeasons <= latest.season ? 'completed' : 'waiting', what)
            }
          }
        }
      }
    }
  }
  const last = show(1, { status: 'watching', currentEpisode: 7, totalEpisodes: 8 })
  assert.equal(episodeStep(last, 1, null).status, 'waiting', 'no answer: wait, never complete')
})

test('episodes numbered across seasons: the season button starts at the real first episode', () => {
  const info: TMDBShowInfo = {
    totalSeasons: 2, ended: false, latestAired: { season: 2, episode: 70 }, lastSeason: { seasonNumber: 2, episodeCount: 16 },
    seasons: [{ seasonNumber: 1, episodeCount: 61, firstEpisode: 1 }, { seasonNumber: 2, episodeCount: 16, firstEpisode: 62 }],
  }
  assert.equal(seasonStep(show(1, { currentEpisode: 61 }), 1, info).currentEpisode, 62)
  assert.equal(episodeStep(show(1, { currentSeason: 2, currentEpisode: 1 }), 1, info).currentEpisode, 63, 'saved as 2x1 by older versions')
  assert.equal(episodeStep(show(1, { currentSeason: 2, currentEpisode: 69 }), 1, info).status, 'waiting')
})

// Blue Lock: ARM puts the second entry in a TMDB season that does not exist
const blueLock = () => {
  tmdb[1] = { seasons: [{ count: 38 }], latest: { season: 1, episode: 38 } }
  arm[1] = [{ anilist: 101, season: 1 }, { anilist: 102, season: 2 }]
  anilist[101] = { id: 101, episodes: 24, year: 2022 }
  anilist[102] = { id: 102, episodes: 14, year: 2024, sequel: { id: 103, status: 'NOT_YET_RELEASED' } }
}
const linked = { animeChecked: undefined, anilistIds: [101, 102] }

test('an anime links with its progress in the right season and stays waiting', async () => {
  blueLock()
  setList([show(1, { currentEpisode: 38, animeChecked: undefined })])
  await linkAnimeShows()
  await checkShowReleases()
  const [s] = await saved()
  assert.deepEqual([at(s), s.status, s.anilistIds, s.totalSeasons], ['2x14', 'waiting', [101, 102, 103], 3])
  assert.equal(log().length, 0)
})

test('progress misplaced by v2.4.4 is repaired, and a false move to watching undone', async () => {
  blueLock()
  setList([
    show(1, { ...linked, currentEpisode: 38 }),
    show(2, { ...linked, tmdbId: 1, currentEpisode: 38, status: 'watching' }),
    show(3, { ...linked, tmdbId: 1, currentEpisode: 30, status: 'watching' }),
    show(4, { ...linked, tmdbId: 1, currentEpisode: 38, status: 'completed' }),
  ])
  await repairAnimeShows()
  const list = await saved()
  assert.deepEqual(list.map((s) => `${at(s)} ${s.status}`), ['2x14 waiting', '2x14 waiting', '2x6 watching', '2x14 completed'])
  await repairAnimeShows()
  assert.deepEqual(await saved(), list, 'a second run changes nothing')
})

test('a season only TMDB has moves the show to TMDB seasons and still alerts', async () => {
  tmdb[5] = { seasons: [{ count: 12 }, { count: 12 }, { count: 12 }], latest: { season: 3, episode: 1 } }
  arm[5] = [{ anilist: 501, season: 1 }, { anilist: 502, season: 2 }]
  anilist[501] = { id: 501, episodes: 12, year: 2020 }
  anilist[502] = { id: 502, episodes: 12, year: 2021 }
  setList([show(5, { anilistIds: [501, 502], animeChecked: undefined, currentSeason: 2, currentEpisode: 12 })])
  await checkShowReleases()
  const [s] = await saved()
  assert.deepEqual([at(s), s.status, s.anilistIds, s.animeChecked], ['2x12', 'watching', undefined, true])
  assert.match(log()[0].message, /Season 3 Episode 1/)
})

test('a season ARM knows but no sequel leads to is picked up', async () => {
  tmdb[6] = { seasons: [{ count: 12 }, { count: 12 }], latest: { season: 2, episode: 1 } }
  arm[6] = [{ anilist: 601, season: 1 }, { anilist: 602, season: 2 }]
  anilist[601] = { id: 601, episodes: 12, year: 2020 }
  anilist[602] = { id: 602, episodes: 12, year: 2026, status: 'RELEASING' }
  setList([show(6, { anilistIds: [601], animeChecked: undefined, currentEpisode: 12 })])
  await checkShowReleases()
  const [s] = await saved()
  assert.deepEqual([at(s), s.status, s.anilistIds], ['1x12', 'watching', [601, 602]])
})

test('a check repairs misplaced progress first, so a list imported later alerts nothing false', async () => {
  blueLock()
  setList([show(1, { ...linked, currentEpisode: 38 }), show(2, { ...linked, tmdbId: 1, currentEpisode: 37 })])
  await checkShowReleases()
  assert.deepEqual((await saved()).map((s) => `${at(s)} ${s.status}`), ['2x14 waiting', '2x13 watching'])
  assert.deepEqual(log().map((n) => n.message), ['Episode 14 is out, check it out!'])
})

test('misplaced progress in a season AniList lacks goes back to TMDB seasons', async () => {
  tmdb[7] = { seasons: [{ count: 23 }, { count: 4 }], latest: { season: 2, episode: 4 }, ended: true }
  arm[7] = [{ anilist: 701, season: 1 }]
  anilist[701] = { id: 701, episodes: 23 }
  setList([show(7, { anilistIds: [701], animeChecked: undefined, currentSeason: 2, currentEpisode: 4, status: 'completed' })])
  await repairAnimeShows()
  const [s] = await saved()
  assert.deepEqual([at(s), s.status, s.anilistIds, s.totalSeasons], ['2x4', 'completed', undefined, 2])
})

test('one title that cannot be looked up does not stop the rest from linking', async () => {
  blueLock()
  tmdb[9] = { seasons: [], latest: null, status: 500 }
  arm[9] = [{ anilist: 901, season: 1 }]
  setList([show(9, { animeChecked: undefined }), show(1, { currentEpisode: 38, animeChecked: undefined })])
  await linkAnimeShows()
  assert.deepEqual((await saved()).map(at), ['1x1', '2x14'])
})

test('the final episode of an anime TMDB calls ended waits when more is announced or likely', async () => {
  const year = new Date().getFullYear()
  const running = { status: 'RELEASING' }
  const film = (id: number, over: Partial<Entry> = {}): Entry => ({ id, format: 'MOVIE', episodes: 1, year, ...over })
  // AniList lists only the direct sequel of an entry, so a film's own sequel is on the film's page
  const cases: [string, Partial<Entry>, Entry[], Show['status']][] = [
    ['nothing more', { year }, [], 'completed'],
    ['a film is announced (Solo Leveling)', { year, sequel: film(1, { status: 'NOT_YET_RELEASED' }) }, [], 'waiting'],
    ['the film is out and is the end', { year, sequel: film(2) }, [film(2)], 'completed'],
    ['the film is out, the next one announced (Demon Slayer)', { year, sequel: film(3) },
      [film(3, { sequel: film(4, { status: 'NOT_YET_RELEASED' }) })], 'waiting'],
    ['much manga is left (Hell\'s Paradise)', { year, source: { status: 'FINISHED', chapters: 127 } }, [], 'waiting'],
    ['the manga is covered (Fire Force)', { year, source: { status: 'FINISHED', chapters: 50 } }, [], 'completed'],
    ['the manga still runs', { year, source: running }, [], 'waiting'],
    ['the manga still runs, but nothing for years', { year: year - 5, source: running }, [], 'completed'],
    ['a cancelled sequel', { year, sequel: film(5, { status: 'CANCELLED' }) }, [], 'completed'],
  ]
  cases.forEach(([, entry, films], i) => {
    const id = 7000 + i
    tmdb[id] = { seasons: [{ count: 12 }], latest: { season: 1, episode: 12 }, ended: true }
    arm[id] = [{ anilist: id, season: 1 }]
    anilist[id] = { id, episodes: 12, ...entry }
    for (const f of films) anilist[f.id] = f
  })
  setList(cases.map((_, i) => show(7000 + i, { status: 'watching', currentEpisode: 11, anilistIds: [7000 + i] })))
  for (const s of await saved()) await stepEpisode(s, 1)
  assert.deepEqual((await saved()).map((s, i) => [cases[i][0], at(s), s.status]), cases.map((c) => [c[0], '1x12', c[3]]))
})

test('an import never mixes progress from one numbering with seasons of another', async () => {
  setList([show(1, { ...linked, currentSeason: 2, currentEpisode: 14 })])
  const { anilistIds: _ids, ...old } = show(1, { currentEpisode: 38, updatedAt: 9, animeChecked: undefined })
  await mergeMedia([old])
  assert.deepEqual([at((await saved())[0]), (await saved())[0].anilistIds], ['1x38', undefined], 'links again on the next check')
  const { currentSeason: _s, currentEpisode: _e, ...noProgress } = show(1, { ...linked, updatedAt: 10 })
  await mergeMedia([noProgress])
  assert.deepEqual([at((await saved())[0]), (await saved())[0].anilistIds], ['1x38', undefined])
})
