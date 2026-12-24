import test from 'node:test'
import assert from 'node:assert/strict'
import { compareAiredEpisodes as compare, type TMDBAiredEpisode } from '../src/services/aired-episode'
import {
  beforeMisplaced,
  canHoldTmdb,
  isMisplaced,
  latestAnimeEpisode,
  placeEpisode,
  toAnimeProgress,
  toTmdbProgress,
  type AnimeSeason,
  type TmdbAiring,
} from '../src/services/season-map'

/** "1:24 2:14 -:0*": ARM's TMDB season and the episode count of each AniList entry. * has not started. */
const anime = (text: string): AnimeSeason[] =>
  text.split(' ').map((part, i) => {
    const [, season, episodes, mark] = part.match(/^(-|\d+):(\d+)(\*|~)?$/)!
    return {
      anilistId: i + 1,
      tmdbSeason: season === '-' ? undefined : Number(season),
      episodes: Number(episodes),
      started: mark !== '*',
      done: !mark,
    }
  })
/** "1:59 2:12": episodes per TMDB season. */
const tmdb = (text: string, latest: string, ended = false): TmdbAiring => ({
  seasons: text.split(' ').map((part) => {
    const [seasonNumber, episodeCount] = part.split(':').map(Number)
    return { seasonNumber, episodeCount }
  }),
  latestAired: ep(latest),
  ended,
})
const ep = (text: string): TMDBAiredEpisode => {
  const [season, episode] = text.split('x').map(Number)
  return { season, episode }
}
const show = (at: TMDBAiredEpisode | null) => (at ? `${at.season}x${at.episode}` : 'none')

// Real shows, as ARM, AniList and TMDB had them in December 2026
const REAL: [name: string, anilist: string, tmdb: string, latest: string, episodes: Record<string, string>][] = [
  ['Blue Lock, ARM names a season TMDB lacks', '1:24 2:14 -:0*', '1:38', '1x38', { '1x24': '1x24', '1x25': '2x1', '1x38': '2x14' }],
  ['Jujutsu Kaisen, ARM seasons out of order', '1:24 2:23 1:12 1:0*', '1:59', '1x59', { '1x40': '2x16', '1x59': '3x12' }],
  ['Attack on Titan, cours inside a season', '1:25 2:12 3:12 3:10 4:16 4:12 4:1', '1:25 2:12 3:22 4:28', '4x28', { '3x15': '4x3', '4x28': '6x12' }],
  ['Initial D, ARM seasons one off', '1:26 2:13 4:24 5:14 6:4', '1:26 2:13 3:24 4:14 5:4', '5x4', { '3x1': '3x1', '4x14': '4x14', '5x4': '5x4' }],
  ['Gundam SEED, ARM has one season', '1:50 1:50', '1:50 2:50', '2x50', { '2x1': '2x1', '2x50': '2x50' }],
  ['Captain Tsubasa, one entry over five seasons', '1:128 6:47 7:52', '1:26 2:26 3:26 4:26 5:24', '5x24', { '2x1': '1x27', '5x24': '1x128' }],
  ['Monogatari, counts differ by a few', '1:15 2:11 3:26 4:12 5:7 6:14', '1:12 2:11 3:23 4:12 5:15', '5x14', { '2x1': '2x1', '5x8': '6x1' }],
  ['Mashle, TMDB counts a recap', '1:12 2:12 3:0*', '1:25', '1x25', { '1x24': '2x12', '1x25': '2x12' }],
]

for (const [name, anilist, seasons, latest, episodes] of REAL) {
  test(name, () => {
    const a = anime(anilist)
    const t = tmdb(seasons, latest)
    assert.ok(canHoldTmdb(a, t))
    for (const [from, to] of Object.entries(episodes)) assert.equal(show(placeEpisode(ep(from), a, t)), to, from)
  })
}

test('shows AniList cannot hold stay on TMDB seasons', () => {
  const lacking: [string, string, string][] = [
    ['8:26', '1:167 2:26', '2x26'], // InuYasha: ARM lacks the first 167
    ['5:43', '1:22 2:35 3:25 4:27 5:13 6:30', '6x30'], // Fist of the North Star
    ['1:12 4:12', '1:12 2:12 3:12 4:12', '4x12'], // Legend of the Galactic Heroes
    ['3:13 4:13 5:13', '1:131', '1x131'], // Butt Detective
    ['1:12 2:10 3:15', '1:12 2:15 3:15', '3x15'], // Record of Ragnarok
  ]
  for (const [a, t, latest] of lacking) assert.ok(!canHoldTmdb(anime(a), tmdb(t, latest)), a)
})

test('a TMDB season that starts before AniList says so counts', () => {
  assert.equal(show(placeEpisode(ep('2x1'), anime('1:12 2:12*'), tmdb('1:12 2:12', '2x1'))), '2x1')
  assert.equal(show(placeEpisode(ep('1x13'), anime('1:12 1:12*'), tmdb('1:13', '1x13'))), '1x12')
})

test('episodes numbered across seasons', () => {
  const t = tmdb('1:33 2:32 3:8', '3x73')
  t.seasons = t.seasons.map((s, i) => ({ ...s, firstEpisode: [1, 34, 66][i] }))
  assert.equal(show(placeEpisode(ep('3x73'), anime('1:203'), t)), '1x73')
  assert.equal(show(placeEpisode(ep('2x34'), anime('1:203'), t)), '1x34')
})

test('an ended show counts a finished special TMDB has no episode for', () => {
  const a = anime('1:25 2:12 3:12 3:10 4:16 4:12 4:1')
  assert.equal(show(latestAnimeEpisode(a, tmdb('1:25 2:12 3:22 4:28', '4x28', true))), '7x1')
  assert.equal(show(latestAnimeEpisode(anime('1:12 2:12 -:0*'), tmdb('1:24', '1x24', true))), '2x12')
  assert.equal(latestAnimeEpisode(anime('1:12*'), { seasons: [], latestAired: null, ended: false }), null)
})

test('progress v2.4.4 misplaced goes back where it was', () => {
  const cases: [string, string, string, string, string][] = [
    ['1:24 2:14 -:0*', '1:38', '1x38', '1x38', '2x14'], // Blue Lock
    ['1:24 2:23 1:12 1:0*', '1:59', '1x59', '4x23', '3x12'], // Jujutsu Kaisen
    ['1:12 2:12 -:0*', '1:24', '1x24', '1x15', '2x3'], // Dandadan
  ]
  for (const [a, t, latest, saved, right] of cases) {
    assert.ok(isMisplaced(ep(saved), anime(a)), saved)
    const original = beforeMisplaced(ep(saved), anime(a), tmdb(t, latest))!
    assert.equal(show(toAnimeProgress(original, anime(a), tmdb(t, latest))), right)
    assert.ok(!isMisplaced(ep(right), anime(a)), right)
  }
  assert.ok(!isMisplaced(ep('3x1'), anime('1:12 2:12 3:0*')), 'episode 1 of an announced season is fine')
  assert.equal(beforeMisplaced(ep('2x40'), anime('1:12 2:12'), tmdb('1:24', '1x24')), null)
})

/** Every list of up to `max` items. */
const lists = <T>(items: T[], max: number): T[][] =>
  max === 0 ? [[]] : [...lists(items, max - 1), ...lists(items, max - 1).filter((l) => l.length === max - 1).flatMap((l) => items.map((i) => [...l, i]))]

// Not samples: every combination of up to 3 TMDB seasons and 3 AniList entries, with any ARM season,
// any latest episode, any number of started entries, ended or not, for every aired episode.
// Counts 1 and 4 (0 is unknown) differ by more than the two extras that are tolerated.
test('order, caught up and behind survive every change of seasons', () => {
  const airings = lists([1, 4], 3).filter((l) => l.length)
  const entries = lists(
    [undefined, 1, 2, 3].flatMap((season) => [0, 1, 4].map((episodes) => ({ season, episodes }))),
    3
  ).filter((l) => l.length)
  let checked = 0
  // assert.ok builds its message on every call; millions of them take a minute
  const must = (ok: boolean, rule: string, ...found: unknown[]) => {
    if (!ok) assert.fail(`${rule}: ${JSON.stringify(found)}`)
  }
  const check = (a: AnimeSeason[], t: TmdbAiring, aired: TMDBAiredEpisode[]) => {
    const last = t.latestAired!
    const lastPlaced = placeEpisode(last, a, t)
    const latest = latestAnimeEpisode(a, t)
    const holds = canHoldTmdb(a, t)
    let before: TMDBAiredEpisode | null = null
    for (const x of aired) {
      checked++
      const at = placeEpisode(x, a, t)
      if (!at) {
        must(!holds, 'a show with progress that has no place is not linked', a, t, x)
        continue
      }
      const planned = a[at.season - 1]?.episodes
      must(planned !== undefined && at.episode >= 1 && (!planned || at.episode <= planned), 'in range', a, t, x)
      must(!before || compare(before, at) <= 0, 'order is kept', a, t, x)
      before = at

      const linked = toAnimeProgress(x, a, t)!
      const toLatest = compare(linked, latest!)
      const caughtUp = x === last
      must(caughtUp ? toLatest === 0 : toLatest <= 0, 'caught up stays caught up', a, t, x)
      if (!caughtUp && holds && !lastPlaced!.lost) must(toLatest < 0, 'behind stays behind', a, t, x)

      const back = toTmdbProgress(at, a, t)!
      if (lastPlaced!.missing) must(compare(back, last) < 0, 'episodes AniList lacks are still to watch', a, t, x)
      else if (caughtUp) must(compare(back, last) === 0, 'caught up stays caught up on TMDB', a, t, x)
      must(compare(back, x) >= 0 || lastPlaced!.missing, 'going back loses no progress', a, t, x)
    }
  }
  for (const counts of airings) {
    const all = counts.flatMap((n, s) => Array.from({ length: n }, (_, i) => ({ season: s + 1, episode: i + 1 })))
    const seasons = counts.map((episodeCount, i) => ({ seasonNumber: i + 1, episodeCount }))
    for (const list of entries) {
      for (let started = 0; started <= list.length; started++) {
        const a = list.map((e, i): AnimeSeason => ({
          anilistId: i,
          tmdbSeason: e.season,
          episodes: e.episodes,
          started: i < started,
          done: i < started,
        }))
        for (let n = 1; n <= all.length; n++) {
          const aired = all.slice(0, n)
          check(a, { seasons, latestAired: aired[n - 1], ended: false }, aired)
          check(a, { seasons, latestAired: aired[n - 1], ended: true }, aired)
        }
      }
    }
  }
  assert.ok(checked > 1_000_000, `only ${checked} positions checked`)
})
