import test from 'node:test'
import assert from 'node:assert/strict'
import { lastCheckAfter, nextReleaseCheckAt } from '../src/background/release-check'
import { buildReminderNotice, isReminderDue, pickReminders, remindersSentToday } from '../src/background/reminder-check'
import { getLatestAiredEpisode } from '../src/services/aired-episode'
import { imdbToMedia, parseImdbList } from '../src/services/imdb'
import { titleCandidates, urlTitle } from '../src/services/page-scan'
import { isStoryUnfinished, type Story } from '../src/services/story'
import { parseTMDBShowInfo, withEpisodeList } from '../src/services/tmdb'
import type { TrackedMedia } from '../src/types'
import { formatMinutes, parseMinutes } from '../src/utils/time'

const HOUR = 60 * 60 * 1000

test('when the next episode check is due', () => {
  const now = new Date(2026, 8, 14, 18).getTime()
  assert.equal(nextReleaseCheckAt(6, now, now + HOUR), now + 6 * HOUR)
  assert.equal(nextReleaseCheckAt(24, undefined, now), now, 'first check is due now')
  assert.equal(nextReleaseCheckAt(24, now + 99 * HOUR, now), now, 'clock moved back is due now')
  assert.equal(nextReleaseCheckAt(-1, now, now), null, 'never is off')
  const retryIn = (checked: number, failed: number, hours: number) =>
    nextReleaseCheckAt(hours, lastCheckAfter(checked, failed, hours, now), now)! - now
  assert.equal(retryIn(3, 0, 24), 24 * HOUR)
  assert.equal(retryIn(3, 3, 24), HOUR / 12, 'offline retries soon')
  assert.equal(retryIn(3, 1, 24), HOUR, 'a partial failure retries in an hour')
})

test('reminders', () => {
  const base: TrackedMedia = {
    id: '1', title: 'A', mediaType: 'movie', status: 'watching', watchingUrl: '',
    createdAt: 0, updatedAt: 0, currentMinutes: 0, lastActivityAt: 0,
  }
  const now = 10 * 24 * HOUR
  assert.ok(isReminderDue(base, 24 * 7, now))
  assert.ok(!isReminderDue({ ...base, status: 'waiting' }, 24, now))
  assert.ok(!isReminderDue({ ...base, notify: false }, 24, now))
  assert.ok(!isReminderDue({ ...base, lastRemindedAt: now - HOUR }, 48, now))
  assert.ok(!isReminderDue({ ...base, lastActivityAt: now - HOUR }, 48, now))
  const due = [0, 1, 2, 3].map((i) => ({ ...base, id: String(i), lastActivityAt: i * HOUR }))
  assert.equal(pickReminders(due, 0).map((item) => item.id).join(), '0,1', 'oldest two first')
  const sent = due.map((item, i) => (i < 2 ? { ...item, lastRemindedAt: now } : item))
  assert.equal(pickReminders(due.slice(2), remindersSentToday(sent, now)).length, 0, 'two a day')
  assert.equal(buildReminderNotice({ ...base, watchingUrl: 'https://example.com' }).watchingUrl, 'https://example.com')
})

test('what TMDB says has aired', () => {
  const returning = parseTMDBShowInfo({
    status: 'Returning Series', number_of_seasons: 3,
    seasons: [{ season_number: 0, episode_count: 4 }, { season_number: 2, episode_count: 8 }],
    last_episode_to_air: { season_number: 2, episode_number: 8 },
  })
  assert.deepEqual([returning?.ended, returning?.latestAired, returning?.seasons.length], [false, { season: 2, episode: 8 }, 1])
  const ended = { status: 'Ended', number_of_seasons: 2, last_episode_to_air: { season_number: 2, episode_number: 8 } }
  assert.equal(parseTMDBShowInfo(ended)?.ended, true)
  const more = { ...ended, next_episode_to_air: { season_number: 2, episode_number: 9, air_date: '2999-01-01' } }
  assert.equal(parseTMDBShowInfo(more)?.ended, false, 'a scheduled episode means not ended')
  assert.equal(parseTMDBShowInfo({}), null, 'removed from TMDB')
  const next = { ...ended, next_episode_to_air: { season_number: 3, episode_number: 1, air_date: '2026-05-05' } }
  assert.deepEqual(getLatestAiredEpisode(next, '2026-05-05'), { season: 3, episode: 1 }, 'airing today is out')
  assert.deepEqual(getLatestAiredEpisode(next, '2026-05-04'), { season: 2, episode: 8 })
})

test('whether an anime with nothing announced is likely to go on', () => {
  const now = new Date(2026, 11, 25).getTime()
  const guess = (chapters: number | null, episodes: number, aired: Date | null, status = 'FINISHED', minutes = 24) =>
    isStoryUnfinished({ sources: [{ status, chapters }], minutes: episodes * minutes, lastAired: aired?.getTime() }, now)
  assert.ok(guess(127, 25, new Date(2026, 2, 29)), "Hell's Paradise")
  assert.ok(!guess(304, 73, new Date(2026, 3, 4)), 'Fire Force told it all')
  assert.ok(!guess(108, 37, new Date(2007, 5, 27)), 'Death Note')
  assert.ok(!guess(293, 12, new Date(2019, 2, 30)), 'chapters left, but nothing for years')
  assert.ok(guess(null, 12, new Date(2026, 8, 20), 'RELEASING'))
  assert.ok(guess(null, 12, new Date(2026, 8, 20), 'HIATUS'))
  assert.ok(!guess(null, 12, null, 'RELEASING'), 'an unknown date is no reason to wait')
  assert.ok(!guess(50, 0, new Date(2026, 8, 20)), 'unknown length')
  assert.ok(!guess(60, 12, new Date(2026, 8, 20), 'FINISHED', 48), 'long episodes cover more')
  assert.ok(!isStoryUnfinished({ sources: [], minutes: 288, lastAired: now }, now), 'an original')

  // More story never makes an end likelier; more anime or more time never makes it less likely
  const all = (over: Partial<Story>, chapters: number) =>
    isStoryUnfinished({ sources: [{ status: 'FINISHED', chapters }], minutes: 600, lastAired: now, ...over }, now)
  for (let chapters = 0; chapters < 400; chapters++) {
    for (const minutes of [0, 24, 288, 600, 2400]) {
      for (const years of [0, 1, 2, 3, 4]) {
        const lastAired = now - years * 365 * 24 * HOUR
        if (!all({ minutes, lastAired }, chapters)) continue
        assert.ok(all({ minutes, lastAired }, chapters + 1))
        assert.ok(all({ minutes, lastAired: now }, chapters))
        assert.ok(all({ minutes: Math.max(1, minutes / 2), lastAired }, chapters))
      }
    }
  }
})

test('episode numbers across seasons are recognised from the episode list', () => {
  const info = parseTMDBShowInfo({
    status: 'Returning Series',
    seasons: [{ season_number: 1, episode_count: 61 }, { season_number: 2, episode_count: 16 }],
    last_episode_to_air: { season_number: 2, episode_number: 70 },
  })!
  const list = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ season_number: 2, episode_number: from + i, air_date: '2020-01-01' }))
  const across = withEpisodeList(info, list(62, 77))
  assert.deepEqual(across.seasons.map((s) => s.firstEpisode), [1, 62])
  assert.equal(across.latestAired?.episode, 77, 'the list is ahead of last_episode_to_air')
  assert.equal(withEpisodeList(info, list(1, 16)).seasons[1].firstEpisode, undefined)
  assert.equal(withEpisodeList(info, []).latestAired?.episode, 70)
})

test('IMDb lists', () => {
  const csv =
    '﻿Const,Your Rating,Title,Title Type,Runtime (mins),Year\r\n' +
    'tt1,8,"Dune, Part ""Two""",Movie,166,2024\r\n' +
    'tt2,9,Severance,TV Series,55,2022\n' +
    'tt3,7,An Episode,TV Episode,40,2020\n' +
    'bad,7,Broken,Movie,90,2020\n' +
    '\n'
  const { rows, skipped } = parseImdbList(csv)
  if (rows.length !== 2 || skipped !== 2) throw new Error('imdb: keeps movies and shows, skips the rest')
  if (rows[0].title !== 'Dune, Part "Two"' || rows[0].runtimeMinutes !== 166) {
    throw new Error('imdb: reads quoted fields')
  }
  if (rows[1].mediaType !== 'show' || rows[1].year !== 2022) throw new Error('imdb: TV Series is a show')

  const movie = imdbToMedia(rows[0], null, 'completed', 1)
  if (movie.mediaType !== 'movie' || movie.currentMinutes !== 166 || movie.id !== 'imdb-tt1') {
    throw new Error('imdb: completed movie is watched to the end')
  }
  const info = {
    totalSeasons: 3,
    seasons: [],
    lastSeason: { seasonNumber: 2, episodeCount: 9 },
    latestAired: { season: 2, episode: 9 },
    ended: false,
  }
  const tmdb = { title: 'Severance', mediaType: 'show' as const, tmdbId: 5, showInfo: info }
  const done = imdbToMedia(rows[1], tmdb, 'completed', 1)
  if (done.mediaType !== 'show' || done.currentSeason !== 2 || done.currentEpisode !== 9) {
    throw new Error('imdb: completed show sits at the latest aired episode')
  }
  const next = imdbToMedia(rows[1], tmdb, 'next', 1)
  if (next.mediaType !== 'show' || next.currentSeason !== 0 || next.id !== 'tmdb-show-5') {
    throw new Error('imdb: next up show has not started')
  }
})

test('titles found on a page', () => {
  const got = titleCandidates([
    'Chainsaw Man - Wikipedia',
    'Chainsaw Man (TV series)',
    'Watch Frieren: Beyond Journey’s End Season 2 Episode 3 | Crunchyroll',
    'Breaking Bad S02E05 English Sub',
    '',
    'x',
  ])
  const want = ['Chainsaw Man', 'Frieren: Beyond Journey’s End', 'Breaking Bad']
  if (got.join('|') !== want.join('|')) throw new Error(`page titles: ${got.join('|')}`)
  if (titleCandidates(['Spider-Man: No Way Home'])[0] !== 'Spider-Man: No Way Home') {
    throw new Error('hyphen inside a title stays')
  }
  if (titleCandidates(['Free Guy'])[0] !== 'Free Guy') throw new Error('title words are not site noise')

  const urls: [string, string][] = [
    ['https://en.wikipedia.org/wiki/Chainsaw_Man', 'Chainsaw Man'],
    ['https://www.crunchyroll.com/series/GRVN8MNQY/chainsaw-man', 'chainsaw man'],
    ['https://myanimelist.net/anime/44511/Chainsaw_Man', 'Chainsaw Man'],
    ['https://site.example/watch/chainsaw-man-episode-3.html', 'chainsaw man episode 3'],
    ['https://www.netflix.com/title/81509440', ''],
    ['https://en.wikipedia.org/wiki/Mr._Robot', 'Mr Robot'],
    ['https://example.com/', ''],
  ]
  for (const [url, want] of urls) {
    if (urlTitle(url) !== want) throw new Error(`url title ${url}: ${urlTitle(url)}`)
  }
})

test('minutes as text', () => {
  const shown: [number, string][] = [[0, '0m'], [45, '45m'], [60, '1h'], [120, '2h'], [166, '2h 46m'], [61, '1h 1m']]
  for (const [n, text] of shown) {
    if (formatMinutes(n) !== text) throw new Error(`time: ${n} shows as ${text}`)
    if (parseMinutes(text) !== n) throw new Error(`time: ${text} reads back as ${n}`)
  }
  const typed: [string, number | null][] = [
    ['166', 166], ['2h46', 166], ['2H 46 MIN', 166], ['2 hours 46 minutes', 166], ['2:46', 166],
    ['1.5h', 90], ['1,5h', 90], ['90m', 90], ['', null], ['abc', null], ['1.5', null], ['2:75', null], ['h', null],
  ]
  for (const [text, n] of typed) {
    if (parseMinutes(text) !== n) throw new Error(`time: "${text}" reads as ${n}`)
  }
})
