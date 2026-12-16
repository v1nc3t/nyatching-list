import browser from 'webextension-polyfill'
import { searchTMDB, type TMDBSuggestion } from './tmdb'

// Suggests titles from the page the popup was opened on (e.g. a Wikipedia article).
// Runs only when the popup opens; activeTab grants access to that one tab for that moment.

const MAX_CANDIDATES = 4
const MAX_SUGGESTIONS = 6

/**
 * Runs in the page: serialized by executeScript, so it must not use anything outside itself.
 * Most precise first: structured data names the show outright, headings and title may not.
 */
const readPageHeadings = (): string[] => {
  const media = ['TVSeries', 'Movie', 'TVSeason', 'TVEpisode', 'CreativeWorkSeries']
  const names: string[] = []
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(visit)
    const n = node as Record<string, unknown>
    const types = ([] as unknown[]).concat(n['@type'])
    if (types.some((t) => media.includes(t as string))) {
      // An episode or season page names its show in partOfSeries
      const series = n.partOfSeries as Record<string, unknown> | undefined
      const name = series?.name ?? n.name
      if (typeof name === 'string') names.push(name)
    }
    visit(n['@graph'])
  }
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      visit(JSON.parse(script.textContent ?? ''))
    } catch {
      // Broken JSON on the page: skip that block
    }
  }
  return [
    ...names,
    document.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '',
    ...Array.from(document.querySelectorAll('h1'))
      .slice(0, 3)
      .map((h) => h.textContent ?? ''),
    document.title,
  ]
}

const URL_NOISE = /^(watch|title|titles|series|anime|show|shows|movie|movies|tv|wiki|details?|index|en|en-us)$/i

/** Last readable path part, e.g. /series/GRVN8MNQY/chainsaw-man to "chainsaw man". Ids are skipped. */
export const urlTitle = (url: string): string => {
  try {
    const parts = new URL(url).pathname.split('/').map((p) => decodeURIComponent(p).replace(/\.(html?|php|aspx?)$/i, ''))
    const slug = parts.reverse().find((p) => /[a-z]/.test(p) && /[a-z]{2}/i.test(p) && !URL_NOISE.test(p))
    return slug ? slug.replace(/[-_+.]+/g, ' ').trim() : ''
  } catch {
    return ''
  }
}

/** Site names, "(TV series)", "Watch", season and episode labels removed; duplicates dropped. */
export const titleCandidates = (texts: string[]): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of texts) {
    const title = raw
      .replace(/\s+/g, ' ')
      .split(/\s[|–—·-]\s/)[0]
      .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
      .replace(/^(watch|stream)\s+/i, '')
      .replace(/\s*(,|:)?\s*\b(season|series|episode|ep\.?|part|cour)\s*\d+.*$/i, '')
      .replace(/\s*\bs\d+\s*e\d+.*$/i, '')
      .replace(/\s+(english\s+)?(sub(bed)?|dub(bed)?|online)\b.*$/i, '')
      .trim()
    const key = title.toLowerCase()
    if (title.length < 2 || title.length > 80 || seen.has(key)) continue
    seen.add(key)
    out.push(title)
  }
  return out.slice(0, MAX_CANDIDATES)
}

const readActiveTab = async (): Promise<string[]> => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  const url = tab?.url ?? ''
  if (!tab?.id || !/^https?:\/\//i.test(url)) return []
  let page: string[] = []
  try {
    const [result] = await browser.scripting.executeScript({ target: { tabId: tab.id }, func: readPageHeadings })
    if (Array.isArray(result?.result)) page = result.result as string[]
  } catch {
    // Some pages block scripts; the URL still works
  }
  return [...page, urlTitle(url)]
}

/** TMDB matches for the active tab's headings. Empty on pages scripts cannot run on (browser, store). */
export const suggestFromActiveTab = async (): Promise<TMDBSuggestion[]> => {
  try {
    const candidates = titleCandidates(await readActiveTab())
    const results = await Promise.all(candidates.map(searchTMDB))
    const seen = new Set<string>()
    return results
      .flat()
      .filter((s) => {
        const key = `${s.mediaType}:${s.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, MAX_SUGGESTIONS)
  } catch {
    return []
  }
}

const selfCheckTitleCandidates = (): void => {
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
}

selfCheckTitleCandidates()
