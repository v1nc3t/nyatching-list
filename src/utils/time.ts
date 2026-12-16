// "Just now", "5m ago", "3h ago", "2d ago"
export const formatTimestamp = (ts: number): string => {
  const diffMins = Math.floor((Date.now() - ts) / (1000 * 60))
  if (diffMins < 1) return 'Just now'
  if (diffMins < 60) return `${diffMins}m ago`
  const diffHours = Math.floor(diffMins / 60)
  if (diffHours < 24) return `${diffHours}h ago`
  return `${Math.floor(diffHours / 24)}d ago`
}

// Movie progress and runtime: 45 -> "45m", 120 -> "2h", 166 -> "2h 46m"
export const formatMinutes = (total: number): string => {
  const minutes = Math.max(0, Math.round(total))
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (!h) return `${m}m`
  return m ? `${h}h ${m}m` : `${h}h`
}

const HOURS_MINUTES = /^(?:(\d+(?:[.,]\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*(?:m(?:in(?:ute)?s?)?)?)?$/

// Reads what people type for a duration: "166", "2h 46m", "2h46", "2h", "46m", "1.5h", "2:46".
// null when it is empty or not a duration.
export const parseMinutes = (text: string): number | null => {
  const value = text.trim().toLowerCase()
  if (!value) return null
  const clock = /^(\d+):([0-5]\d)$/.exec(value)
  if (clock) return Number(clock[1]) * 60 + Number(clock[2])
  const parts = HOURS_MINUTES.exec(value)
  if (!parts || (parts[1] === undefined && parts[2] === undefined)) return null
  const hours = parts[1] ? Number(parts[1].replace(',', '.')) : 0
  return Math.round(hours * 60) + (parts[2] ? Number(parts[2]) : 0)
}

const selfCheckMinutes = (): void => {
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
}

selfCheckMinutes()
