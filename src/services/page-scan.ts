import browser from 'webextension-polyfill'
import { searchTMDB, type TMDBSuggestion } from './tmdb'

// Suggests titles from the page the popup was opened on (e.g. a Wikipedia article).
// Runs only when the popup opens; activeTab grants access to that one tab for that moment.

const MAX_CANDIDATES = 4
const MAX_SUGGESTIONS = 6

/** Runs in the page: serialized by executeScript, so it must not use anything outside itself. */
const readPageHeadings = (): string[] => [
  document.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '',
  ...Array.from(document.querySelectorAll('h1'))
    .slice(0, 3)
    .map((h) => h.textContent ?? ''),
  document.title,
]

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
  if (!tab?.id || !/^https?:\/\//i.test(tab.url ?? '')) return []
  const [result] = await browser.scripting.executeScript({ target: { tabId: tab.id }, func: readPageHeadings })
  return Array.isArray(result?.result) ? (result.result as string[]) : []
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
}

selfCheckTitleCandidates()
