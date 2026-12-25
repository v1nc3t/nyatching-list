// TMDB says "Ended" as soon as no more episodes are planned, so an anime between seasons looks the
// same as a finished one. AniList knows more: sequels in any form, and how much source is left.

export interface StorySource {
  /** AniList status of the manga or novel. */
  status?: string | null
  /** Manga only. AniList counts chapters once it has finished. */
  chapters?: number | null
}

export interface Story {
  sources: StorySource[]
  /** Minutes of anime out, films included. */
  minutes: number
  /** When the last of it aired. undefined while unknown. */
  lastAired?: number
}

const EPISODE_MINUTES = 24
/** Anime cover 2 to 4 chapters an episode. Hell's Paradise has 5.1 for each it aired, Fire Force ended at 4.2. */
const CHAPTERS_PER_EPISODE = 4.5
/** Past this without news, more is unlikely. */
const STILL_LIKELY_MS = 3 * 365 * 24 * 60 * 60 * 1000

/**
 * A guess, for anime with nothing announced: it aired in the last three years, and the manga or
 * novel still runs or has far more chapters than the episodes could have covered.
 */
export const isStoryUnfinished = ({ sources, minutes, lastAired }: Story, now: number = Date.now()): boolean => {
  if (lastAired === undefined || now - lastAired > STILL_LIKELY_MS) return false
  if (sources.some((s) => s.status === 'RELEASING' || s.status === 'HIATUS')) return true
  const chapters = Math.max(0, ...sources.map((s) => s.chapters ?? 0))
  return minutes > 0 && chapters / (minutes / EPISODE_MINUTES) > CHAPTERS_PER_EPISODE
}
